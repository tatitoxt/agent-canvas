import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { getDaemonClient } from "../store/board-connect";
import { useBoard } from "../store/board";
import {
  EMPTY_PLAN_UI_SNAPSHOT,
  nextPlanDraftRevision,
  planUiCacheKey,
  sanitizedPlanDraftScope,
  usePlanUiStore,
  type PlanComposer,
  type PlanDependencyEdit,
  type PlanUiSnapshot,
} from "../store/planUi";
import type { PlanTaskAction, PlanTaskAutonomy, PlanTaskData, PlanTaskState, SnapshotPlanTask } from "../daemon/client";
import { dependencyCyclePath, layoutPlanGraph, planTaskLineage } from "../lib/planGraph";
import { buildPlanHtml, collectEvidenceAssets, downloadTextFile, planExportFilename } from "../lib/planExport";
import { suggestPlanDependencies, type PlanDependencySuggestion } from "../lib/planDependencySuggestions";
import { EmptyState } from "./EmptyState";
import { usePanelActions } from "./panelCtx";
import { panelRoot } from "./panelChrome";
import "./PlanPanel.css";

const STATES: PlanTaskState[] = ["proposed", "todo", "doing", "review", "done", "rejected"];
const STATE_LABEL: Record<PlanTaskState, string> = {
  proposed: "Proposed",
  todo: "Ready queue",
  doing: "Doing",
  review: "Review",
  done: "Done",
  rejected: "Rejected",
};

const kindLabel: Record<string, string> = {
  reject: "Reason for rejection",
  sendback: "Feedback for the agent",
  note: "Plan note",
  answer: "Answer for the agent",
  finish: "Finish summary",
};

let handledPlanFocusN = 0;

type StateValue<T> = T | ((current: T) => T);

function stateValue<T>(next: StateValue<T>, current: T): T {
  return typeof next === "function" ? (next as (current: T) => T)(current) : next;
}

function clearSavedPlanDraft(submittedRevision: number, submittedSelectedId: number | null): { cacheKey: string; selectionUnchanged: boolean } | null {
  const store = usePlanUiStore.getState();
  const entry = Object.entries(store.snapshots).find(([, snapshot]) => snapshot.draftRevision === submittedRevision);
  if (!entry) return null;
  const [cacheKey, cached] = entry;
  store.updateSnapshot(cacheKey, (current) => {
    if (current.draftRevision !== submittedRevision) return current;
    return {
      ...current,
      draftOpen: false,
      title: "",
      brief: "",
      key: "",
      workspaceId: "",
      priority: 0,
      autonomy: "review",
      dependsOn: [],
    };
  });
  return { cacheKey, selectionUnchanged: cached.selectedId === submittedSelectedId };
}

function clearSavedPlanComposer(taskId: number, submitted: PlanComposer) {
  const store = usePlanUiStore.getState();
  const cacheKey = Object.keys(store.snapshots).find((key) => store.snapshots[key].composers[taskId] === submitted);
  if (!cacheKey) return;
  store.updateSnapshot(cacheKey, (cached) => {
    if (cached.composers[taskId] !== submitted) return cached;
    const composers = { ...cached.composers };
    delete composers[taskId];
    return { ...cached, composers };
  });
}

function taskKey(task: SnapshotPlanTask): string {
  return task.task_key || `#${task.id}`;
}

function shortTime(value?: string | null): string {
  if (!value) return "—";
  return value.replace("T", " ").replace(/\.\d+Z?$/, "").replace(/Z$/, " UTC");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sortTasks(tasks: SnapshotPlanTask[]): SnapshotPlanTask[] {
  return [...tasks].sort((a, b) => b.priority - a.priority || a.id - b.id);
}

function autonomyText(task: SnapshotPlanTask): string | null {
  if (task.autonomy === "review") return null;
  return task.autonomy === "yolo" ? "auto chain" : "stop before";
}

const AUTONOMY_OPTIONS: Array<{ value: PlanTaskAutonomy; label: string }> = [
  { value: "review", label: "default review policy" },
  { value: "yolo", label: "YOLO chain" },
  { value: "stop_before", label: "stop before this" },
];

function autonomyLabel(value: PlanTaskAutonomy): string {
  return AUTONOMY_OPTIONS.find((option) => option.value === value)?.label ?? value;
}


function sameDependencyScope(a: SnapshotPlanTask, b: SnapshotPlanTask): boolean {
  return (a.workspace_id ?? null) === (b.workspace_id ?? null);
}

function sameIdSet(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

function AutonomySelect({
  value,
  onChange,
  disabled = false,
  compact = false,
  testId,
  ariaLabel,
}: {
  value: PlanTaskAutonomy;
  onChange: (next: PlanTaskAutonomy) => void;
  disabled?: boolean;
  compact?: boolean;
  testId: string;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const focusMenuOnOpen = useRef(false);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsidePress);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePress);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const estimatedMenuHeight = 112;
      const viewportPadding = 8;
      const openUp = window.innerHeight - rect.bottom < estimatedMenuHeight + viewportPadding
        && rect.top > estimatedMenuHeight + viewportPadding;
      const width = Math.max(rect.width, 210);
      const left = Math.max(viewportPadding, Math.min(rect.left, window.innerWidth - width - viewportPadding));
      const top = openUp
        ? Math.max(viewportPadding, rect.top - estimatedMenuHeight - 4)
        : Math.max(viewportPadding, Math.min(window.innerHeight - estimatedMenuHeight - viewportPadding, rect.bottom + 4));
      setMenuPos({ left, top, width });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !menuPos || !focusMenuOnOpen.current) return;
    const frame = requestAnimationFrame(() => {
      focusMenuOnOpen.current = false;
      const selected = menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      (selected ?? menuRef.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, menuPos]);

  const closeAndFocusTrigger = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const closeAndMoveFocus = (backwards: boolean) => {
    setOpen(false);
    const trigger = triggerRef.current;
    if (!trigger) return;
    const focusables = Array.from(document.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((element) =>
      !menuRef.current?.contains(element) &&
      element.getClientRects().length > 0 &&
      !element.closest("[inert]"),
    );
    const index = focusables.indexOf(trigger);
    const target = index >= 0 ? focusables[index + (backwards ? -1 : 1)] : undefined;
    (target ?? trigger).focus();
  };

  return (
    <div className={`plan-autonomy-field${compact ? " compact" : ""}`} ref={rootRef}>
      <button
        type="button"
        ref={triggerRef}
        data-testid={testId}
        className="plan-input plan-autonomy-trigger"
        aria-label={`${ariaLabel}: ${autonomyLabel(value)}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled) return;
          if (!open) focusMenuOnOpen.current = true;
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            closeAndFocusTrigger();
            return;
          }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          event.stopPropagation();
          if (open) {
            const selected = menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
            (selected ?? menuRef.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
            return;
          }
          focusMenuOnOpen.current = true;
          setOpen(true);
        }}
      >
        {autonomyLabel(value)}
      </button>
      {open && !disabled && createPortal(
        <div
          className="plan-autonomy-menu"
          role="listbox"
          aria-label={ariaLabel}
          ref={menuRef}
          style={menuPos ?? { left: 0, top: 0, width: 0, visibility: "hidden" }}
          onKeyDown={(event) => {
            if (event.key === "Tab") {
              event.preventDefault();
              event.stopPropagation();
              closeAndMoveFocus(event.shiftKey);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeAndFocusTrigger();
              return;
            }
            moveDependencyFocus(event);
          }}
        >
          {AUTONOMY_OPTIONS.map((option) => {
            const selected = option.value === value;
            return (
              <button
                type="button"
                role="option"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                key={option.value}
                className={`plan-autonomy-option${selected ? " selected" : ""}`}
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                  if (!selected) onChange(option.value);
                }}
              >
                <span>{option.label}</span>
                <span aria-hidden="true">{selected ? "✓" : ""}</span>
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}

function moveDependencyFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
  if (options.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  const current = options.findIndex((option) => option === document.activeElement);
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? options.length - 1
      : current < 0
        ? event.key === "ArrowDown" ? 0 : options.length - 1
        : Math.max(0, Math.min(options.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
  options[next]?.focus();
}

function TaskCard({
  task,
  selected,
  dimmed,
  onSelect,
}: {
  task: SnapshotPlanTask;
  selected: boolean;
  dimmed?: boolean;
  onSelect: () => void;
}) {
  const agents = useBoard((state) => state.agents);
  const workspaces = useBoard((state) => state.workspaces);
  const workspace = task.workspace_id ? workspaces[task.workspace_id]?.name ?? task.workspace_id : null;
  const agent = task.agent_id ? agents[task.agent_id]?.name ?? task.agent_id.slice(0, 8) : null;
  return (
    <button
      type="button"
      data-testid={`plan-task-${task.id}`}
      className={`plan-task-card state-${task.state}${selected ? " selected" : ""}${dimmed ? " dimmed" : ""}`}
      onClick={onSelect}
    >
      <span className="plan-card-top">
        <span className="plan-card-title">{task.title}</span>
        <span className="plan-key">{taskKey(task)}</span>
      </span>
      <span className="plan-card-meta">
        {(task.state === "todo" || autonomyText(task) || task.pending_question) && (
          <span className="plan-meta-line plan-meta-primary">
            {task.state === "todo" && <span className="plan-meta-item emphasis">{task.ready ? "ready" : `blocked ${task.blocked_by.length}`}</span>}
            {autonomyText(task) && <span className="plan-meta-item">{autonomyText(task)}</span>}
            {task.pending_question && <span className="plan-meta-item emphasis">waiting for you</span>}
          </span>
        )}
        {(workspace || agent || task.depends_on.length > 0) && (
          <span className="plan-meta-line plan-meta-secondary">
            {workspace && <span className="plan-meta-item">{workspace}</span>}
            {agent && <span className="plan-meta-item">{agent}</span>}
            {task.depends_on.length > 0 && <span className="plan-meta-item">{task.depends_on.length} dep{task.depends_on.length === 1 ? "" : "s"}</span>}
          </span>
        )}
      </span>
    </button>
  );
}

function PlanArtifactEvidence({ artifactId }: { artifactId: string }) {
  const artifact = useBoard((state) => state.artifacts[artifactId]);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSrc(null);
    setError(null);
    if (!artifact?.has_blob) return;
    const client = getDaemonClient();
    if (!client) {
      setError("Daemon unavailable");
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    void client.artifactAsset(artifactId).then((url) => {
      if (cancelled) {
        URL.revokeObjectURL(url);
        return;
      }
      objectUrl = url;
      setSrc(url);
    }).catch((loadError) => {
      if (!cancelled) setError(errorMessage(loadError));
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactId, artifact?.has_blob]);

  if (!artifact) {
    return <div className="plan-attachment"><div className="plan-detail-text">Evidence metadata is still syncing.</div></div>;
  }
  if (artifact.has_blob) {
    return (
      <figure className="plan-attachment plan-attachment-visual" data-testid="plan-attachment-visual">
        {src ? <img src={src} alt={artifact.title} /> : <div className="plan-attachment-loading">{error ?? "Loading visual evidence…"}</div>}
        <figcaption>
          <strong>{artifact.title}</strong>
          {artifact.text && <span>{artifact.text}</span>}
        </figcaption>
      </figure>
    );
  }
  return (
    <div className="plan-attachment">
      <strong>{artifact.title}</strong>
      {artifact.path && <div className="plan-attachment-path">{artifact.path}</div>}
      {artifact.text && <div className="plan-detail-text">{artifact.text}</div>}
    </div>
  );
}

function PlanPanelInner({ panelId }: { panelId?: string }) {
  const activeBoard = useBoard((state) => state.activeBoard);
  const canvasId = useBoard((state) => state.canvasId);
  const planTasks = useBoard((state) => state.planTasks);
  const planFocus = useBoard((state) => state.planFocus);
  const workspaces = useBoard((state) => state.workspaces);
  const agents = useBoard((state) => state.agents);
  const notify = useBoard((state) => state.notify);
  const planTaskLaunchSupported = useBoard((state) => state.planTaskLaunchSupported);
  const planTaskDependencyEditSupported = useBoard((state) => state.planTaskDependencyEditSupported);
  const planTaskDependencyCasSupported = useBoard((state) => state.planTaskDependencyCasSupported);
  const operatorAccess = useBoard((state) => state.botAccess);
  const spawn = useBoard((state) => state.spawn);
  const setReviewAgent = useBoard((state) => state.setReviewAgent);
  const openPanelNode = useBoard((state) => state.openPanelNode);
  const { openTerm } = usePanelActions();

  const cacheKey = planUiCacheKey(canvasId, activeBoard, panelId ?? "panel-plan");
  const uiSnapshot = usePlanUiStore((state) => state.snapshots[cacheKey]) ?? EMPTY_PLAN_UI_SNAPSHOT;
  const updateSnapshot = usePlanUiStore((state) => state.updateSnapshot);
  const {
    view,
    showDone,
    selectedId,
    draftOpen,
    title,
    brief,
    key,
    workspaceId,
    priority,
    autonomy,
    dependsOn,
    draftRevision,
    startAgentId,
    composers,
    dependencyEdit,
  } = uiSnapshot;
  const updateUi = (updater: (current: PlanUiSnapshot) => PlanUiSnapshot) => updateSnapshot(cacheKey, updater);
  const setView = (next: StateValue<"graph" | "board">) => updateUi((current) => ({ ...current, view: stateValue(next, current.view) }));
  const setShowDone = (next: StateValue<boolean>) => updateUi((current) => ({ ...current, showDone: stateValue(next, current.showDone) }));
  const setSelectedId = (next: StateValue<number | null>) => updateUi((current) => ({ ...current, selectedId: stateValue(next, current.selectedId) }));
  const setDraftOpen = (next: StateValue<boolean>) => updateUi((current) => ({ ...current, draftOpen: stateValue(next, current.draftOpen) }));
  const setTitle = (next: StateValue<string>) => updateUi((current) => ({ ...current, title: stateValue(next, current.title), draftRevision: nextPlanDraftRevision() }));
  const setBrief = (next: StateValue<string>) => updateUi((current) => ({ ...current, brief: stateValue(next, current.brief), draftRevision: nextPlanDraftRevision() }));
  const setKey = (next: StateValue<string>) => updateUi((current) => ({ ...current, key: stateValue(next, current.key), draftRevision: nextPlanDraftRevision() }));
  const setWorkspaceId = (next: StateValue<string>) => updateUi((current) => ({ ...current, workspaceId: stateValue(next, current.workspaceId), draftRevision: nextPlanDraftRevision() }));
  const setPriority = (next: StateValue<number>) => updateUi((current) => ({ ...current, priority: stateValue(next, current.priority), draftRevision: nextPlanDraftRevision() }));
  const setAutonomy = (next: StateValue<"review" | "yolo" | "stop_before">) => updateUi((current) => ({ ...current, autonomy: stateValue(next, current.autonomy), draftRevision: nextPlanDraftRevision() }));
  const setDependsOn = (next: StateValue<number[]>) => updateUi((current) => ({ ...current, dependsOn: stateValue(next, current.dependsOn), draftRevision: nextPlanDraftRevision() }));
  const setStartAgentId = (next: StateValue<string>) => updateUi((current) => ({ ...current, startAgentId: stateValue(next, current.startAgentId) }));
  const setDependencyEdit = (next: StateValue<PlanDependencyEdit | null>) => updateUi((current) => ({ ...current, dependencyEdit: stateValue(next, current.dependencyEdit) }));
  const setComposers = (next: StateValue<Record<number, PlanComposer>>) => updateUi((current) => ({ ...current, composers: stateValue(next, current.composers) }));
  const [detail, setDetail] = useState<PlanTaskData["detail"]>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const previousSelectedId = useRef(selectedId);
  const focusTarget = !panelId || panelId === "panel-plan";

  const tasks = useMemo(
    () => sortTasks(Object.values(planTasks).filter((task) => task.board_id === activeBoard)),
    [planTasks, activeBoard],
  );
  const reviewQueue = useMemo(() => tasks.filter((task) => task.state === "review"), [tasks]);
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const selected = selectedId == null ? undefined : byId.get(selectedId);
  const visibleWorkspaces = useMemo(
    () => Object.values(workspaces).filter((workspace) => (workspace.board_id ?? "main") === activeBoard),
    [workspaces, activeBoard],
  );

  useEffect(() => {
    if (!focusTarget || !planFocus || handledPlanFocusN === planFocus.n || !byId.has(planFocus.taskId)) return;
    handledPlanFocusN = planFocus.n;
    setSelectedId(planFocus.taskId);
  }, [focusTarget, planFocus, byId]);

  useEffect(() => {
    if (previousSelectedId.current === selectedId) return;
    previousSelectedId.current = selectedId;
    setStartAgentId("");
    setDependencyEdit(null);
  }, [selectedId]);

  const cachedComposer = selectedId == null ? null : composers[selectedId] ?? null;
  const composer = cachedComposer?.kind === "answer" &&
    (cachedComposer.question ?? null) !== (selected?.pending_question ?? null)
    ? null
    : cachedComposer;
  const setComposer = (next: PlanComposer | null) => {
    if (selectedId == null) return;
    setComposers((current) => {
      const updated = { ...current };
      if (next) updated[selectedId] = next;
      else delete updated[selectedId];
      return updated;
    });
  };

  useEffect(() => {
    if (!selected) return;
    const pendingQuestion = selected.pending_question ?? null;
    setComposers((current) => {
      const existing = current[selected.id];
      if (existing?.kind !== "answer" || (existing.question ?? null) === pendingQuestion) return current;
      const updated = { ...current };
      delete updated[selected.id];
      return updated;
    });
  }, [selected]);

  useEffect(() => {
    if (!dependencyEdit) return;
    const task = byId.get(dependencyEdit.taskId);
    if (!task || task.state === "done" || task.state === "rejected") setDependencyEdit(null);
  }, [dependencyEdit, byId]);

  useEffect(() => () => {
    const instanceId = panelId ?? "panel-plan";
    const stillOpen = Boolean(useBoard.getState().panelNodes[activeBoard]?.[instanceId]);
    if (!stillOpen) usePlanUiStore.getState().deleteSnapshot(cacheKey);
  }, [activeBoard, cacheKey, panelId]);

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    const client = getDaemonClient();
    if (!client) return;
    let cancelled = false;
    setDetailLoading(true);
    void client.planTasks({ op: "show", task_id: selected.id }).then((data) => {
      if (!cancelled) setDetail(data.detail ?? null);
    }).catch((error) => {
      if (!cancelled) notify(`Could not load plan task: ${errorMessage(error)}`);
    }).finally(() => {
      if (!cancelled) setDetailLoading(false);
    });
    return () => { cancelled = true; };
  }, [selected, notify]);

  const laneLabel = (workspace: string | null) => {
    if (!workspace) return "Board";
    return workspaces[workspace]?.name ?? workspace;
  };
  const doneCount = useMemo(() => tasks.filter((task) => task.state === "done").length, [tasks]);
  const graphTasks = useMemo(
    () => showDone ? tasks : tasks.filter((task) => task.state !== "done"),
    [tasks, showDone],
  );
  const graph = useMemo(() => layoutPlanGraph(graphTasks, laneLabel), [graphTasks, workspaces]);
  const editingTask = dependencyEdit ? byId.get(dependencyEdit.taskId) : undefined;
  const pickingEdges = Boolean(dependencyEdit && editingTask);
  const lineage = useMemo(
    () => pickingEdges
      ? { upstream: new Set<number>(), downstream: new Set<number>() }
      : selected
        ? planTaskLineage(tasks, selected.id)
        : { upstream: new Set<number>(), downstream: new Set<number>() },
    [tasks, selected, pickingEdges],
  );
  const displayedGraph = useMemo(() => {
    if (!pickingEdges || !dependencyEdit || !editingTask) return graph;
    const previewTasks = graphTasks.map((task) =>
      task.id === editingTask.id ? { ...task, depends_on: dependencyEdit.dependsOn } : task,
    );
    return layoutPlanGraph(previewTasks, laneLabel);
  }, [pickingEdges, dependencyEdit, editingTask, graph, graphTasks, workspaces]);
  const dependencySuggestions = useMemo(
    () => planTaskDependencyEditSupported ? suggestPlanDependencies(
      tasks,
      Object.values(agents).filter((agent) =>
        (agent.worktree || agent.branch) && (agent.status !== "exited" || (agent.files ?? 0) > 0),
      ),
    ) : [],
    [tasks, agents, planTaskDependencyEditSupported],
  );

  const run = async (action: PlanTaskAction, success?: string): Promise<PlanTaskData | null> => {
    const client = getDaemonClient();
    if (!client) {
      notify("Plan tasks are unavailable until the daemon connects.");
      return null;
    }
    setBusy(true);
    try {
      const data = await client.planTasks(action);
      if (success) notify(success);
      return data;
    } catch (error) {
      notify(errorMessage(error));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const exportPlanHtml = async () => {
    const client = getDaemonClient();
    if (!client) {
      notify("Plan export is unavailable until the daemon connects.");
      return;
    }
    if (!tasks.length) return;
    setExporting(true);
    try {
      const data = await client.planTasks({ op: "list", board_id: activeBoard, include_events: true });
      const exportedTasks = data.tasks ?? [];
      const state = useBoard.getState();
      const artifactIds = [...new Set(exportedTasks.flatMap((task) => task.artifact_ids))]
        .filter((artifactId) => state.artifacts[artifactId]?.has_blob);
      const evidenceAssets = await collectEvidenceAssets(artifactIds, (artifactId) => client.artifactAsset(artifactId));
      const html = buildPlanHtml({
        boardId: activeBoard,
        boardName: state.boards[activeBoard] ?? activeBoard,
        tasks: exportedTasks,
        artifacts: state.artifacts,
        agents: state.agents,
        workspaces: state.workspaces,
        evidenceAssets,
      });
      downloadTextFile(planExportFilename(activeBoard), html);
      notify(`Exported a read-only HTML snapshot of ${exportedTasks.length} plan task${exportedTasks.length === 1 ? "" : "s"}.`);
    } catch (error) {
      notify(`Could not export the plan: ${errorMessage(error)}`);
    } finally {
      setExporting(false);
    }
  };

  const applyDependencySuggestion = async (suggestion: PlanDependencySuggestion) => {
    const downstream = byId.get(suggestion.downstreamId);
    const upstream = byId.get(suggestion.upstreamId);
    if (!downstream || !upstream || downstream.depends_on.includes(suggestion.upstreamId)) return;
    await run({
      op: "add_dependencies",
      task_id: downstream.id,
      depends_on: [suggestion.upstreamId],
    }, `${taskKey(downstream)} now waits for ${taskKey(upstream)}.`);
  };

  const beginDependencyEdit = () => {
    if (!selected) return;
    setView("graph");
    setDependencyEdit({ taskId: selected.id, dependsOn: [...selected.depends_on], baselineDependsOn: [...selected.depends_on], error: null });
  };

  const toggleDependencyPick = (task: SnapshotPlanTask) => {
    if (!dependencyEdit || !editingTask || task.id === editingTask.id || !sameDependencyScope(editingTask, task)) return;
    setDependencyEdit((current) => {
      if (!current || current.taskId !== editingTask.id) return current;
      const chosen = current.dependsOn.includes(task.id);
      const next = chosen
        ? current.dependsOn.filter((id) => id !== task.id)
        : [...new Set([...current.dependsOn, task.id])];
      if (!chosen) {
        const cycle = dependencyCyclePath(tasks, editingTask.id, next);
        if (cycle) {
          const path = cycle.map((id) => {
            const item = byId.get(id);
            return item ? taskKey(item) : `#${id}`;
          }).join(" → ");
          return { ...current, error: `That edge would close a dependency cycle: ${path}.` };
        }
      }
      return { ...current, dependsOn: next, error: null };
    });
  };

  const saveDependencyEdit = async () => {
    if (!dependencyEdit || !editingTask) return;
    if (!sameIdSet(editingTask.depends_on, dependencyEdit.baselineDependsOn)) {
      setDependencyEdit((current) => current ? { ...current, error: "These edges changed elsewhere while you were editing. Cancel and reopen the editor to review the latest graph." } : current);
      return;
    }
    const data = await run({
      op: "set_dependencies",
      task_id: dependencyEdit.taskId,
      depends_on: dependencyEdit.dependsOn,
      expected_depends_on: dependencyEdit.baselineDependsOn,
    }, "Dependency edges updated.");
    if (data) setDependencyEdit(null);
  };

  const submitDraft = async () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const submittedRevision = draftRevision;
    const submittedSelectedId = selectedId;
    const submittedScope = draftScope;
    const submittedWorkspaceId = submittedScope.workspaceId;
    const submittedDependsOn = submittedScope.dependsOn;
    if (workspaceId !== submittedWorkspaceId || dependsOn.length !== submittedDependsOn.length) {
      updateUi((current) => ({
        ...current,
        workspaceId: submittedWorkspaceId,
        dependsOn: submittedDependsOn,
        draftRevision: nextPlanDraftRevision(),
      }));
      notify("The proposal's workspace or dependencies moved boards. Review the updated scope, then save it again.");
      return;
    }
    const data = await run({
      op: "propose",
      board_id: activeBoard,
      title: trimmed,
      brief: brief.trim(),
      task_key: key.trim() || null,
      depends_on: submittedDependsOn,
      workspace_id: submittedWorkspaceId || null,
      priority,
      autonomy,
    }, "Plan task proposed.");
    if (!data) return;
    const cleared = clearSavedPlanDraft(submittedRevision, submittedSelectedId);
    const created = data.created?.[0] ?? data.detail?.task.id;
    if (cleared?.selectionUnchanged && created) {
      usePlanUiStore.getState().updateSnapshot(cleared.cacheKey, (current) => ({ ...current, selectedId: created }));
    }
  };

  const nextReviewIdAfter = (currentId: number): number | null => {
    const index = reviewQueue.findIndex((task) => task.id === currentId);
    const next = index >= 0
      ? reviewQueue[index + 1] ?? reviewQueue.find((task) => task.id !== currentId)
      : reviewQueue[0];
    return next && next.id !== currentId ? next.id : null;
  };

  const advanceReviewSelection = (fromId: number, nextId: number | null) => {
    if (nextId == null) return;
    const store = usePlanUiStore.getState();
    if (store.snapshots[cacheKey]?.selectedId !== fromId) return;
    store.updateSnapshot(cacheKey, (current) => current.selectedId === fromId ? { ...current, selectedId: nextId } : current);
  };

  const runReviewDecision = async (action: PlanTaskAction, success: string): Promise<void> => {
    const currentId = action.op === "set_state" ? action.task_id : null;
    const nextId = currentId == null ? null : nextReviewIdAfter(currentId);
    const data = await run(action, success);
    if (data && currentId != null) advanceReviewSelection(currentId, nextId);
  };

  const updateSelectedAutonomy = async (nextAutonomy: PlanTaskAutonomy) => {
    if (!selected || nextAutonomy === selected.autonomy) return;
    const success = nextAutonomy === "yolo"
      ? "YOLO chain approved."
      : nextAutonomy === "stop_before"
        ? "Stop-before boundary set."
        : "Default review policy restored.";
    await run({ op: "set_autonomy", task_id: selected.id, autonomy: nextAutonomy }, success);
  };

  const submitComposer = async () => {
    if (!selected || !composer?.text.trim()) return;
    const text = composer.text.trim();
    const submittedComposer = composer;
    const submittedTaskId = selected.id;
    const nextReviewId = selected.state === "review" && (composer.kind === "sendback" || composer.kind === "reject")
      ? nextReviewIdAfter(selected.id)
      : null;
    const action: PlanTaskAction = composer.kind === "reject"
      ? { op: "set_state", task_id: selected.id, state: "rejected", reason: text }
      : composer.kind === "sendback"
        ? { op: "set_state", task_id: selected.id, state: "doing", reason: text }
        : composer.kind === "answer"
          ? { op: "answer", task_id: selected.id, answer: text, expected_question: composer.question ?? null }
          : composer.kind === "finish"
            ? { op: "finish", task_id: selected.id, summary: text }
            : { op: "note", task_id: selected.id, body: text };
    const success = {
      answer: "Answer recorded.",
      note: "Plan note added.",
      finish: "Finish summary recorded.",
      reject: "Plan task rejected.",
      sendback: "Plan task sent back to the agent.",
    }[composer.kind];
    const data = await run(action, success);
    if (data) {
      clearSavedPlanComposer(submittedTaskId, submittedComposer);
      if (nextReviewId != null) advanceReviewSelection(submittedTaskId, nextReviewId);
    }
  };

  const draftScope = useMemo(
    () => sanitizedPlanDraftScope(workspaceId, dependsOn, visibleWorkspaces, tasks),
    [workspaceId, dependsOn, visibleWorkspaces, tasks],
  );
  const dependencyOptions = tasks.filter((task) =>
    draftScope.workspaceId ? task.workspace_id === draftScope.workspaceId : !task.workspace_id,
  );
  const startableAgents = selected
    ? Object.values(agents).filter((agent) =>
      (agent.board_id ?? "main") === selected.board_id &&
      (!selected.workspace_id || agent.workspace_id === selected.workspace_id) &&
      agent.status !== "exited",
    )
    : [];
  const assignedAgent = selected?.agent_id ? agents[selected.agent_id] : undefined;
  const launchWorktree = (task: SnapshotPlanTask) => {
    const preferredCli = (task.workspace_id ? workspaces[task.workspace_id]?.agent_chain?.[0] : null) || "claude";
    const sent = spawn(
      `plan-${task.id}`,
      preferredCli,
      task.workspace_id ?? undefined,
      "supervised",
      undefined,
      undefined,
      undefined,
      undefined,
      task.id,
    );
    if (sent) notify(`Launching a worktree for ${taskKey(task)}.`);
    else notify("This daemon does not support Plan worktree launches yet; restart it and try again.");
  };
  const reviewableAgent = assignedAgent &&
    (assignedAgent.board_id ?? "main") === activeBoard &&
    (assignedAgent.worktree || assignedAgent.branch) &&
    (assignedAgent.status !== "exited" || (assignedAgent.files ?? 0) > 0)
    ? assignedAgent
    : undefined;
  const counts = STATES.map((state) => tasks.filter((task) => task.state === state).length);
  const readyCount = tasks.filter((task) => task.state === "todo" && task.ready).length;
  const waitingCount = tasks.filter((task) => task.pending_question).length;
  const editingSelectedDependencies = Boolean(selected && dependencyEdit?.taskId === selected.id);
  const displayedDependencies = editingSelectedDependencies ? dependencyEdit?.dependsOn ?? [] : selected?.depends_on ?? [];
  const canEditDependencies = Boolean(
    selected &&
    operatorAccess &&
    planTaskDependencyEditSupported &&
    planTaskDependencyCasSupported &&
    selected.state !== "done" &&
    selected.state !== "rejected",
  );

  return (
    <div className="plan-panel" style={panelRoot} data-testid="plan-panel">
      <div className="plan-header">
        <div className="plan-titleblock">
          <strong>Plan</strong>
          <span>{tasks.length} tasks · {readyCount} ready{waitingCount ? ` · ${waitingCount} waiting for you` : ""}</span>
        </div>
        <div className="plan-segmented" role="tablist" aria-label="Plan view">
          <button type="button" className={view === "graph" ? "active" : ""} onClick={() => setView("graph")}>Graph</button>
          <button type="button" className={view === "board" ? "active" : ""} onClick={() => setView("board")}>Board</button>
        </div>
        {view === "graph" && doneCount > 0 && (
          <button
            type="button"
            className={`plan-button subtle plan-fold-toggle${showDone ? " active" : ""}`}
            aria-pressed={showDone}
            onClick={() => setShowDone((current) => !current)}
          >
            {showDone ? "Hide" : "Show"} done · {doneCount}
          </button>
        )}
        <button type="button" className="plan-button subtle" disabled={exporting || busy || tasks.length === 0} onClick={() => void exportPlanHtml()}>
          {exporting ? "Exporting…" : "Export HTML"}
        </button>
        <button type="button" className="plan-button primary" onClick={() => setDraftOpen((open) => !open)}>
          {draftOpen ? "Close" : "New task"}
        </button>
      </div>

      {draftOpen && (
        <form
          className="plan-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitDraft();
          }}
        >
          <div className="plan-form-grid">
            <label className="wide">
              Title
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What should an agent do?" maxLength={240} autoFocus />
            </label>
            <label className="wide">
              Brief
              <textarea value={brief} onChange={(event) => setBrief(event.target.value)} placeholder="Context, acceptance criteria, constraints" />
            </label>
            <label>
              Key
              <input value={key} onChange={(event) => setKey(event.target.value)} placeholder="optional, e.g. OR-03" maxLength={80} />
            </label>
            <label>
              Workspace
              <select value={draftScope.workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setDependsOn([]); }}>
                <option value="">Board</option>
                {visibleWorkspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
              </select>
            </label>
            <label>
              Priority
              <input type="number" value={priority} onChange={(event) => setPriority(Number(event.target.value) || 0)} min={-999} max={999} />
            </label>
            <div className="plan-field">
              <span>Autonomy</span>
              <AutonomySelect
                value={autonomy}
                onChange={(next) => setAutonomy(next)}
                disabled={busy}
                testId="draft-autonomy-control"
                ariaLabel="new task autonomy"
              />
            </div>
            <div className="plan-field wide">
              <span>Depends on</span>
              <div className="plan-dependency-list" role="listbox" aria-multiselectable="true" aria-label="Depends on" onKeyDown={moveDependencyFocus}>
                {dependencyOptions.length === 0 ? (
                  <div className="plan-dependency-empty">No tasks in this scope yet.</div>
                ) : dependencyOptions.map((task, index) => {
                  const chosen = dependsOn.includes(task.id);
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={chosen}
                      key={task.id}
                      tabIndex={index === 0 ? 0 : -1}
                      className={`plan-dependency-option${chosen ? " selected" : ""}`}
                      onClick={() => setDependsOn((current) => chosen ? current.filter((id) => id !== task.id) : [...current, task.id])}
                    >
                      <span className="plan-dependency-title">{taskKey(task)} — {task.title}</span>
                      <span className="plan-dependency-check" aria-hidden="true">{chosen ? "✓" : ""}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="plan-form-actions">
            <button type="button" className="plan-button subtle" onClick={() => setDraftOpen(false)}>Cancel</button>
            <button type="submit" className="plan-button primary" disabled={!title.trim() || busy}>Add proposal</button>
          </div>
        </form>
      )}

      {dependencySuggestions.length > 0 && (
        <div className="plan-dependency-suggestions" data-testid="plan-dependency-suggestions">
          <div className="plan-suggestion-heading">
            <strong>Conflict radar ordering</strong>
            <span>{dependencySuggestions.length} suggestion{dependencySuggestions.length === 1 ? "" : "s"}</span>
          </div>
          {dependencySuggestions.slice(0, 2).map((suggestion) => {
            const upstream = byId.get(suggestion.upstreamId);
            const downstream = byId.get(suggestion.downstreamId);
            if (!upstream || !downstream) return null;
            return (
              <div className="plan-suggestion-row" key={`${suggestion.upstreamId}-${suggestion.downstreamId}`}>
                <div className="plan-suggestion-copy">
                  <span>{taskKey(downstream)} should wait for {taskKey(upstream)}</span>
                  <small title={suggestion.paths.join("\n")}>
                    {suggestion.paths.slice(0, 2).join(" · ")}{suggestion.paths.length > 2 ? ` · +${suggestion.paths.length - 2}` : ""}
                  </small>
                </div>
                <button
                  type="button"
                  className="plan-button subtle"
                  disabled={busy}
                  onClick={() => void applyDependencySuggestion(suggestion)}
                >
                  Add dependency
                </button>
              </div>
            );
          })}
          {dependencySuggestions.length > 2 && (
            <div className="plan-suggestion-more">+{dependencySuggestions.length - 2} more overlap{dependencySuggestions.length - 2 === 1 ? "" : "s"}</div>
          )}
        </div>
      )}

      <div className="plan-body">
        <div className="plan-main" data-testid="plan-main">
          {tasks.length === 0 ? (
            <div className="plan-empty-wrap">
              <EmptyState compact icon="plan" title="No plan tasks yet" hint="propose the first task or let an agent use canvasctl task">
                A durable Plan-DAG turns loose agents into an ordered software factory.
              </EmptyState>
            </div>
          ) : view === "board" ? (
            <div className="plan-kanban" data-testid="plan-kanban">
              {STATES.map((state, index) => {
                const column = tasks.filter((task) => task.state === state);
                return (
                  <section className="plan-column" key={state} data-testid={`plan-column-${state}`}>
                    <div className="plan-column-head"><span>{STATE_LABEL[state]}</span><span>{counts[index]}</span></div>
                    <div className="plan-column-body">
                      {column.map((task) => (
                        <TaskCard key={task.id} task={task} selected={selected?.id === task.id} onSelect={() => setSelectedId(task.id)} />
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          ) : graph.nodes.length === 0 ? (
            <div className="plan-empty-wrap">
              <EmptyState compact icon="plan" title="Done work is folded" hint={`${doneCount} done task${doneCount === 1 ? "" : "s"} hidden`}>
                Use Show done when you need to inspect completed tasks or edit their downstream ordering.
              </EmptyState>
            </div>
          ) : (
            <div className="plan-graph-canvas" data-testid="plan-graph" style={{ width: displayedGraph.width, height: displayedGraph.height }}>
              {displayedGraph.lanes.map((lane) => (
                <div key={lane.key || "board"} className="plan-lane" style={{ top: lane.y, height: lane.height }}>
                  <span className="plan-lane-label">{lane.label}</span>
                </div>
              ))}
              <svg className="plan-graph-edges" width={displayedGraph.width} height={displayedGraph.height} aria-hidden="true">
                {displayedGraph.edges.filter((edge) => !edge.redundant || (pickingEdges && edge.to === editingTask?.id)).map((edge) => {
                  const active = !pickingEdges && selected && ((edge.from === selected.id || edge.to === selected.id) ||
                    (lineage.upstream.has(edge.from) && lineage.upstream.has(edge.to)) ||
                    (lineage.downstream.has(edge.from) && lineage.downstream.has(edge.to)));
                  const dimmed = !pickingEdges && selected && !active;
                  return <path key={edge.id} className={`plan-edge${edge.redundant ? " redundant" : ""}${active ? " active" : ""}${dimmed ? " dimmed" : ""}`} d={edge.path} />;
                })}
              </svg>
              {displayedGraph.nodes.map((node) => {
                const inLineage = pickingEdges || !selected || node.task.id === selected.id || lineage.upstream.has(node.task.id) || lineage.downstream.has(node.task.id);
                const editingNode = pickingEdges && editingTask?.id === node.task.id;
                const picked = Boolean(pickingEdges && dependencyEdit?.dependsOn.includes(node.task.id));
                const pickable = Boolean(pickingEdges && editingTask && node.task.id !== editingTask.id && sameDependencyScope(editingTask, node.task));
                return (
                  <button
                    type="button"
                    key={node.task.id}
                    data-testid={`plan-graph-task-${node.task.id}`}
                    aria-pressed={pickingEdges && pickable ? picked : undefined}
                    disabled={Boolean(pickingEdges && !pickable && !editingNode)}
                    className={`plan-graph-node state-${node.task.state}${selected?.id === node.task.id ? " selected" : ""}${inLineage ? "" : " dimmed"}${editingNode ? " edge-editing" : ""}${picked ? " edge-picked" : ""}${pickingEdges && !pickable && !editingNode ? " edge-unavailable" : ""}`}
                    style={{ left: node.x, top: node.y }}
                    onClick={() => pickingEdges ? toggleDependencyPick(node.task) : setSelectedId(node.task.id)}
                  >
                    <span className="plan-card-top">
                      <span className="plan-card-title">{node.task.title}</span>
                      <span className="plan-key">{taskKey(node.task)}</span>
                    </span>
                    <span className="plan-card-meta">
                      <span className="plan-meta-line plan-meta-primary">
                        <span className={`plan-meta-item${node.task.state === "todo" ? " emphasis" : ""}`}>{node.task.state === "todo" ? (node.task.ready ? "ready" : "blocked") : STATE_LABEL[node.task.state]}</span>
                        {autonomyText(node.task) && <span className="plan-meta-item">{autonomyText(node.task)}</span>}
                        {node.task.pending_question && <span className="plan-meta-item emphasis">waiting</span>}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <aside className="plan-detail" data-testid="plan-detail">
          {!selected ? (
            <>
              <h2>Task detail</h2>
              <div className="plan-detail-section">
                <div className="plan-detail-text">Select a card to review its brief, dependencies, audit trail and human decisions.</div>
              </div>
            </>
          ) : (
            <>
              <h2>{selected.title}</h2>
              <dl className="plan-detail-grid">
                <dt>Key</dt><dd>{taskKey(selected)}</dd>
                <dt>State</dt><dd>{STATE_LABEL[selected.state]}{selected.state === "todo" ? ` · ${selected.ready ? "ready" : "blocked"}` : ""}</dd>
                <dt>Autonomy</dt>
                <dd>
                  {selected.state === "done" || selected.state === "rejected" ? (
                    autonomyLabel(selected.autonomy)
                  ) : (
                    <AutonomySelect
                      compact
                      value={selected.autonomy}
                      onChange={(next) => void updateSelectedAutonomy(next)}
                      disabled={busy}
                      testId="task-autonomy-control"
                      ariaLabel="task autonomy"
                    />
                  )}
                </dd>
                <dt>Workspace</dt><dd>{selected.workspace_id ? laneLabel(selected.workspace_id) : "Board"}</dd>
                <dt>Agent</dt><dd>{selected.agent_id ? agents[selected.agent_id]?.name ?? selected.agent_id : "unassigned"}</dd>
                <dt>Updated</dt><dd>{shortTime(selected.updated_at)}</dd>
              </dl>

              <div className="plan-detail-actions">
                {selected.agent_id && agents[selected.agent_id] && (
                  <button type="button" className="plan-button subtle" onClick={() => openTerm({ id: selected.agent_id!, name: agents[selected.agent_id!]?.name ?? "agent" })}>Terminal</button>
                )}
                {reviewableAgent && (
                  <button type="button" className="plan-button subtle" onClick={() => { setReviewAgent(reviewableAgent.id); openPanelNode("review"); }}>Review diff</button>
                )}
                {selected.state === "proposed" && (
                  <button type="button" className="plan-button primary" disabled={busy} onClick={() => void run({ op: "set_state", task_id: selected.id, state: "todo" }, "Plan task approved.")}>Approve</button>
                )}
                {selected.state === "review" && (
                  <>
                    <button type="button" className="plan-button primary" disabled={busy || selected.blocked_by.length > 0} title={selected.blocked_by.length > 0 ? "Waiting for unfinished dependencies" : undefined} onClick={() => void runReviewDecision({ op: "set_state", task_id: selected.id, state: "done" }, "Plan task accepted.")}>Accept done</button>
                    <button type="button" className="plan-button" disabled={busy} onClick={() => setComposer({ kind: "sendback", text: "" })}>Send back</button>
                  </>
                )}
                {selected.state === "doing" && (
                  <>
                    <button type="button" className="plan-button primary" disabled={busy || selected.blocked_by.length > 0} title={selected.blocked_by.length > 0 ? "Waiting for unfinished dependencies" : undefined} onClick={() => setComposer({ kind: "finish", text: "" })}>Mark finished</button>
                    <button type="button" className="plan-button" disabled={busy} onClick={() => void run({ op: "set_state", task_id: selected.id, state: "todo" }, "Plan task returned to the ready queue.")}>Return to queue</button>
                  </>
                )}
                {selected.state === "todo" && (
                  <button type="button" className="plan-button" disabled={busy} onClick={() => void run({ op: "set_state", task_id: selected.id, state: "proposed" }, "Plan task returned to proposals.")}>Back to proposed</button>
                )}
                {selected.state === "rejected" && (
                  <button type="button" className="plan-button primary" disabled={busy} onClick={() => void run({ op: "set_state", task_id: selected.id, state: "todo" }, "Plan task reopened.")}>Reopen</button>
                )}
                {(selected.state === "proposed" || selected.state === "todo" || selected.state === "doing" || selected.state === "review") && (
                  <button type="button" className="plan-button danger" disabled={busy} onClick={() => setComposer({ kind: "reject", text: "" })}>Reject</button>
                )}
                <button type="button" className="plan-button subtle" disabled={busy} onClick={() => setComposer({ kind: "note", text: "" })}>Add note</button>
              </div>
              {(selected.state === "doing" || selected.state === "review") && selected.blocked_by.length > 0 && (
                <div className="plan-detail-text" data-testid="plan-completion-blocked">
                  Completion waits for {selected.blocked_by.length} upstream task{selected.blocked_by.length === 1 ? "" : "s"}.
                </div>
              )}

              {selected.state === "todo" && selected.ready && (
                <section className="plan-detail-section">
                  <div className="plan-detail-label">{planTaskLaunchSupported ? "Launch or assign" : "Assign this task"}</div>
                  {planTaskLaunchSupported && (
                    <>
                      <div className="plan-launch-row">
                        <button type="button" className="plan-button primary" disabled={busy} onClick={() => launchWorktree(selected)}>Launch worktree</button>
                      </div>
                      <div className="plan-detail-text plan-launch-copy">Launches a fresh agent in the task workspace, claims the task and types its task brief.</div>
                    </>
                  )}
                  <div className="plan-detail-label">Existing agent</div>
                  <div className="plan-start-row">
                    <select className="plan-input" value={startAgentId} onChange={(event) => setStartAgentId(event.target.value)} aria-label="assign task to agent">
                      <option value="">unassigned / manual</option>
                      {startableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                    </select>
                    <button type="button" className="plan-button" disabled={busy} onClick={() => void run({ op: "start", task_id: selected.id, agent_id: startAgentId || null }, "Plan task started.")}>Start</button>
                  </div>
                  <div className="plan-detail-text">Manual starts only record the assignment; they do not type into the agent.</div>
                </section>
              )}

              {composer && (
                <div className="plan-composer">
                  <div className="plan-detail-label">{kindLabel[composer.kind]}</div>
                  <textarea value={composer.text} onChange={(event) => setComposer({ ...composer, text: event.target.value })} autoFocus />
                  <div className="plan-composer-actions">
                    <button type="button" className="plan-button subtle" onClick={() => setComposer(null)}>Cancel</button>
                    <button type="button" className="plan-button primary" disabled={!composer.text.trim() || busy} onClick={() => void submitComposer()}>Save</button>
                  </div>
                </div>
              )}

              {selected.brief && (
                <section className="plan-detail-section">
                  <div className="plan-detail-label">Brief</div>
                  <div className="plan-detail-text">{selected.brief}</div>
                </section>
              )}
              {selected.pending_question && (
                <section className="plan-detail-section">
                  <div className="plan-detail-label">Waiting for you</div>
                  <div className="plan-detail-text">{selected.pending_question}</div>
                  <div className="plan-detail-actions">
                    <button type="button" className="plan-button primary" onClick={() => setComposer({ kind: "answer", text: "", question: selected.pending_question ?? null })}>Answer</button>
                  </div>
                </section>
              )}
              {selected.finish_summary && (
                <section className="plan-detail-section">
                  <div className="plan-detail-label">Finish summary</div>
                  <div className="plan-detail-text">{selected.finish_summary}</div>
                </section>
              )}
              {selected.rejected_reason && (
                <section className="plan-detail-section">
                  <div className="plan-detail-label">Rejected because</div>
                  <div className="plan-detail-text">{selected.rejected_reason}</div>
                </section>
              )}
              {selected.artifact_ids.length > 0 && (
                <section className="plan-detail-section" data-testid="plan-attachments">
                  <div className="plan-detail-label">Evidence</div>
                  <div className="plan-attachments">
                    {selected.artifact_ids.map((artifactId) => <PlanArtifactEvidence key={artifactId} artifactId={artifactId} />)}
                  </div>
                </section>
              )}
              <section className="plan-detail-section" data-testid="plan-dependencies">
                <div className="plan-detail-label-row">
                  <div className="plan-detail-label">Depends on</div>
                  {canEditDependencies && !editingSelectedDependencies && (
                    <button type="button" className="plan-button subtle" disabled={busy} onClick={beginDependencyEdit}>Edit edges</button>
                  )}
                </div>
                {displayedDependencies.length === 0 ? (
                  <div className="plan-detail-text">No upstream dependencies.</div>
                ) : displayedDependencies.map((id) => {
                  const dep = byId.get(id);
                  return dep ? (
                    <button key={id} type="button" className="plan-link-button" disabled={editingSelectedDependencies} onClick={() => setSelectedId(id)}>{taskKey(dep)} — {dep.title}</button>
                  ) : <div key={id} className="plan-detail-text">#{id}</div>;
                })}
                {editingSelectedDependencies && dependencyEdit && editingTask && (
                  <div className="plan-edge-editor" data-testid="plan-edge-editor">
                    <div className="plan-detail-text">Click graph cards in this task's scope to toggle upstream work. Cards outside the scope stay unavailable.</div>
                    {dependencyEdit.error && <div className="plan-edge-error" role="alert" data-testid="plan-edge-cycle-error">{dependencyEdit.error}</div>}
                    <div className="plan-composer-actions">
                      <button type="button" className="plan-button subtle" disabled={busy} onClick={() => setDependencyEdit(null)}>Cancel</button>
                      <button type="button" className="plan-button primary" disabled={busy || sameIdSet(dependencyEdit.dependsOn, editingTask.depends_on)} onClick={() => void saveDependencyEdit()}>Save edges</button>
                    </div>
                  </div>
                )}
              </section>
              <section className="plan-detail-section">
                <div className="plan-detail-label">Audit trail{detailLoading ? " · loading" : ""}</div>
                <div className="plan-events">
                  {(detail?.events ?? []).slice(-8).reverse().map((event) => (
                    <div key={event.id} className="plan-event">
                      <strong>{event.kind}</strong> · {event.actor}
                      <div>{event.body}</div>
                      <time>{shortTime(event.created_at)}</time>
                    </div>
                  ))}
                  {!detailLoading && (detail?.events.length ?? 0) === 0 && <div className="plan-detail-text">No audit events yet.</div>}
                </div>
              </section>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

export function PlanPanel({ panelId }: { panelId?: string }) {
  const activeBoard = useBoard((state) => state.activeBoard);
  const canvasId = useBoard((state) => state.canvasId);
  const instanceKey = planUiCacheKey(canvasId, activeBoard, panelId ?? "panel-plan");
  return <PlanPanelInner key={instanceKey} panelId={panelId} />;
}
