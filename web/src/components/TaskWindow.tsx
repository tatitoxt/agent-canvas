import { useEffect, useRef, useState } from "react";
import { PERMISSION_LEVELS, useBoard } from "../store/board";
import { blankTask, taskAgents, taskError, type CanvasTask } from "../store/canvasTask";
import { ProjectThread } from "./ProjectThread";
import { cliMeta } from "../board/nodes";
import { CliMark } from "./CliMark";
import "./TaskWindow.css";

export function TaskWindow({ id }: { id: string }) {
  const board = useBoard(s => s.activeBoard);
  const canvas = useBoard(s => s.canvasId);
  const task = useBoard(s => s.panelNodes[board]?.[id]?.task ?? blankTask);
  const project = useBoard(s => s.boards[board] || "Main");
  const workspaces = useBoard(s => s.workspaces);
  const choices = Object.values(workspaces).filter(w => (w.board_id ?? "main") === board);
  const ready = useBoard(s => s.connected && !s.snapshotPending);
  const agent = useBoard(s => task.agentId ? s.agents[task.agentId] : task.run
    ? Object.values(s.agents).find(a => a.name === task.run && a.command === task.cli && (a.board_id ?? "main") === board)
    : undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState("");
  const [expired, setExpired] = useState(false);
  const save = useBoard(s => s.updateCanvasTask);
  const error = taskError(task, choices.map(w => w.id));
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
  function start() {
    const s = useBoard.getState();
    const current = s.panelNodes[board]?.[id];
    if (!current || current.task?.run || !ready || error || !task.text.trim() || !canvas || canvas !== s.canvasId || board !== s.activeBoard) return;
    const run = "Task " + crypto.randomUUID().slice(0, 8);
    if (!save(id, { ...task, run, started: Date.now() })) {
      save(id, task);
      setNotice("Could not save task. Check storage before starting.");
      return;
    }
    if (!s.spawn(run, task.cli, task.workspace || undefined, task.permission, undefined, task.text.trim())) {
      save(id, task);
      setNotice("Could not start. Reconnect and try again.");
    }
  }
  return <section className="cv-task nokey nopan" aria-label="Canvas task" onKeyDown={e => e.stopPropagation()}>
    <header>
      <CliMark cli={task.cli} size={16} color={cliMeta(task.cli).color} />
      <select aria-label="Task agent" disabled={!!task.run} value={task.cli} onChange={e => edit({ cli: e.target.value })}>
        {taskAgents.map(a => <option key={a.cmd} value={a.cmd}>{a.label}</option>)}
      </select>
      <span>{agent?.status ?? (task.run ? "Submitted" : "Draft")}</span>
      {task.run ? agent && <button onClick={() => useBoard.getState().requestFocus(agent.id)}>Show terminal</button>
        : <button onClick={() => {
          const s = useBoard.getState();
          if (!task.text && !task.workspace) s.closePanelNode(id);
          s.focusSpawn();
        }}>Advanced spawn</button>}
    </header>
    {task.run ? <>
      {!agent && !task.agentId && <p>{task.text}</p>}
      {agent || task.agentId ? <div className="cv-projects cv-canvas-thread">
        <ProjectThread agent={agent ?? { id: task.agentId!, name: task.run }} canvas={canvas}
          taskPrompt={task.text} provider={taskAgents.find(a => a.cmd === task.cli)?.label ?? task.cli} />
      </div>
        : expired ? <div role="status">Session unavailable. Check running agents before retrying.
          <button onClick={() => { setExpired(false); edit({ run: undefined, started: undefined, agentId: undefined }); }}>Return to draft</button>
        </div> : <p role="status">Waiting for the session…</p>}
    </> : <div className="cv-task-body">
      <h3>What should we work on in <em>{workspaces[task.workspace]?.name || project}</em>?</h3>
      <div className="cv-task-box">
        <textarea ref={input} aria-label="Task description" placeholder="Describe the task…" value={task.text}
          onChange={e => edit({ text: e.target.value.replace(/[\r\n]+/g, " ") })} />
        <footer>
          <select aria-label="Task workspace" value={task.workspace} onChange={e => edit({ workspace: e.target.value })}>
            <option value="">Current directory</option>
            {choices.map(w => <option key={w.id} value={w.id}>{w.name} · new worktree</option>)}
          </select>
          <select aria-label="Task permissions" value={task.permission} onChange={e => edit({ permission: e.target.value })}>
            {PERMISSION_LEVELS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <button disabled={!ready || !canvas || !!error || !task.text.trim()} onClick={start}>Start</button>
        </footer>
      </div>
      {!task.text && <div className="cv-task-starters">
        {["Fix a bug", "Review a change", "Plan a task"].map(label => <button key={label} onClick={() => {
          edit({ text: label + ": " });
          input.current?.focus();
        }}>{label}</button>)}
      </div>}
      <small role="status">{error || notice || (!ready ? "Reconnect to start" : "")}</small>
    </div>}
  </section>;
}
