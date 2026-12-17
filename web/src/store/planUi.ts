import { create } from "zustand";

export type PlanComposer = {
  kind: "reject" | "sendback" | "note" | "answer" | "finish";
  text: string;
  question?: string | null;
};

export type PlanDependencyEdit = {
  taskId: number;
  dependsOn: number[];
  baselineDependsOn: number[];
  error: string | null;
};

export type PlanUiSnapshot = {
  view: "graph" | "board";
  showDone: boolean;
  selectedId: number | null;
  draftOpen: boolean;
  title: string;
  brief: string;
  key: string;
  workspaceId: string;
  priority: number;
  autonomy: "review" | "yolo" | "stop_before";
  dependsOn: number[];
  draftRevision: number;
  startAgentId: string;
  composers: Record<number, PlanComposer>;
  dependencyEdit: PlanDependencyEdit | null;
};

export const EMPTY_PLAN_UI_SNAPSHOT: PlanUiSnapshot = {
  view: "graph",
  showDone: false,
  selectedId: null,
  draftOpen: false,
  title: "",
  brief: "",
  key: "",
  workspaceId: "",
  priority: 0,
  autonomy: "review",
  dependsOn: [],
  draftRevision: 0,
  startAgentId: "",
  composers: {},
  dependencyEdit: null,
};

export function planUiCacheKey(canvasId: string | null | undefined, boardId: string, panelId: string): string {
  return `${canvasId ?? "no-canvas"}:${boardId}:${panelId}`;
}

let planDraftRevision = 0;

export function nextPlanDraftRevision(): number {
  planDraftRevision += 1;
  return planDraftRevision;
}

type PlanUiStore = {
  snapshots: Record<string, PlanUiSnapshot>;
  updateSnapshot: (cacheKey: string, updater: (current: PlanUiSnapshot) => PlanUiSnapshot) => void;
  moveSnapshot: (fromKey: string, toKey: string) => void;
  migrateCanvasSnapshots: (fromCanvasId: string, toCanvasId: string) => void;
  deleteSnapshot: (cacheKey: string) => void;
};

// Plan cards unmount while their board is inactive. Ephemeral form state lives
// outside React so board navigation can restore it and in-flight saves can retire it.
export const usePlanUiStore = create<PlanUiStore>()((set) => ({
  snapshots: {},
  updateSnapshot: (cacheKey, updater) => set((state) => {
    const current = state.snapshots[cacheKey] ?? EMPTY_PLAN_UI_SNAPSHOT;
    const next = updater(current);
    if (next === current) return state;
    return { snapshots: { ...state.snapshots, [cacheKey]: next } };
  }),
  moveSnapshot: (fromKey, toKey) => set((state) => {
    if (fromKey === toKey) return state;
    const snapshot = state.snapshots[fromKey];
    if (!snapshot) return state;
    const snapshots = { ...state.snapshots, [toKey]: snapshot };
    delete snapshots[fromKey];
    return { snapshots };
  }),
  migrateCanvasSnapshots: (fromCanvasId, toCanvasId) => set((state) => {
    const fromPrefix = `${fromCanvasId}:`;
    let changed = false;
    const snapshots = { ...state.snapshots };
    for (const [key, snapshot] of Object.entries(state.snapshots)) {
      if (!key.startsWith(fromPrefix)) continue;
      delete snapshots[key];
      snapshots[`${toCanvasId}:${key.slice(fromPrefix.length)}`] = snapshot;
      changed = true;
    }
    return changed ? { snapshots } : state;
  }),
  deleteSnapshot: (cacheKey) => set((state) => {
    if (!(cacheKey in state.snapshots)) return state;
    const snapshots = { ...state.snapshots };
    delete snapshots[cacheKey];
    return { snapshots };
  }),
}));

export function sanitizedPlanDraftScope(
  workspaceId: string,
  dependsOn: number[],
  workspaces: Array<{ id: string }>,
  tasks: Array<{ id: number; workspace_id?: string | null }>,
): { workspaceId: string; dependsOn: number[] } {
  const scopedWorkspaceId = workspaceId && workspaces.some((workspace) => workspace.id === workspaceId)
    ? workspaceId
    : "";
  const validDependencyIds = new Set(
    tasks
      .filter((task) => scopedWorkspaceId ? task.workspace_id === scopedWorkspaceId : !task.workspace_id)
      .map((task) => task.id),
  );
  return {
    workspaceId: scopedWorkspaceId,
    dependsOn: dependsOn.filter((id) => validDependencyIds.has(id)),
  };
}

export function movePlanUiSnapshotForCard(canvasId: string | null | undefined, panelId: string, fromBoard: string, toBoard: string) {
  const fromKey = planUiCacheKey(canvasId, fromBoard, panelId);
  const toKey = planUiCacheKey(canvasId, toBoard, panelId);
  if (!usePlanUiStore.getState().snapshots[fromKey]) return;
  usePlanUiStore.getState().moveSnapshot(fromKey, toKey);
}

export function migratePendingPlanUiCanvas(canvasId: string) {
  usePlanUiStore.getState().migrateCanvasSnapshots("no-canvas", canvasId);
}
