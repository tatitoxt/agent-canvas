import type React from "react";
import { createElement, Suspense, type ComponentPropsWithoutRef, type ComponentType } from "react";
import { retryableLazy } from "../lib/retryableLazy";
import { usePanelActions } from "./panelCtx";
import { TaskWindow } from "./TaskWindow";
import { PANEL_META, type PanelMeta } from "./panelMeta";

export interface PanelDef extends PanelMeta {
  render: (panelId?: string) => React.ReactNode;
}

/** Every registry panel ships in its own chunk: together they are a third of
 * the app code, but any given session opens a handful of them. The card
 * chrome (title bar, resize, close) is part of PanelNode and renders
 * immediately — only the panel body waits for the chunk, so the fallback
 * below is a few frames of quiet filler, not a layout shift. */
function PanelLoading() {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: "var(--cv-ink-faint)",
        fontSize: "var(--cv-text-xxs)",
        letterSpacing: "0.04em",
      }}
    >
      loading…
    </div>
  );
}

function lazyPanel<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>,
): ComponentType<ComponentPropsWithoutRef<C>> {
  type Props = ComponentPropsWithoutRef<C>;
  const Inner = retryableLazy(loader);
  return function LazyPanel(props: Props) {
    return (
      <Suspense fallback={<PanelLoading />}>
        {createElement(Inner as ComponentType<Props>, props)}
      </Suspense>
    );
  };
}

const CommandCenterPanel = lazyPanel(async () => ({ default: (await import("./CommandCenterPanel")).CommandCenterPanel }));
const PlanPanel = lazyPanel(async () => ({ default: (await import("./PlanPanel")).PlanPanel }));
const InboxPanel = lazyPanel(async () => ({ default: (await import("./InboxPanel")).InboxPanel }));
const AutomationsPanel = lazyPanel(async () => ({ default: (await import("./AutomationsPanel")).AutomationsPanel }));
const BotsPanel = lazyPanel(async () => ({ default: (await import("./BotsPanel")).BotsPanel }));
const LoopsPanel = lazyPanel(async () => ({ default: (await import("./LoopsPanel")).LoopsPanel }));
const PresetsPanel = lazyPanel(async () => ({ default: (await import("./PresetsPanel")).PresetsPanel }));
const ThreadPanel = lazyPanel(async () => ({ default: (await import("./ThreadPanel")).ThreadPanel }));
const AccountsPanel = lazyPanel(async () => ({ default: (await import("./AccountsPanel")).AccountsPanel }));
const UsagePanel = lazyPanel(async () => ({ default: (await import("./UsagePanel")).UsagePanel }));
const MemoryPanel = lazyPanel(async () => ({ default: (await import("./MemoryPanel")).MemoryPanel }));
const GitHubPanel = lazyPanel(async () => ({ default: (await import("./GitHubPanel")).GitHubPanel }));
const NotesPanel = lazyPanel(async () => ({ default: (await import("./NotesPanel")).NotesPanel }));
const ArtifactsPanel = lazyPanel(async () => ({ default: (await import("./ArtifactsPanel")).ArtifactsPanel }));
const VaultPanel = lazyPanel(async () => ({ default: (await import("./VaultPanel")).VaultPanel }));
const SettingsPanel = lazyPanel(async () => ({ default: (await import("./SettingsPanel")).SettingsPanel }));
const SkillsPanel = lazyPanel(async () => ({ default: (await import("./SkillsPanel")).SkillsPanel }));
const HistoryPanel = lazyPanel(async () => ({ default: (await import("./HistoryPanel")).HistoryPanel }));
const SourceControlPanel = lazyPanel(async () => ({ default: (await import("./SourceControlPanel")).SourceControlPanel }));
const ReviewPanel = lazyPanel(async () => ({ default: (await import("./ReviewPanel")).ReviewPanel }));
const DevTicketsPanel = lazyPanel(async () => ({ default: (await import("./DevTicketsPanel")).DevTicketsPanel }));
const RepoExplorerPanel = lazyPanel(async () => ({ default: (await import("./RepoExplorerPanel")).RepoExplorerPanel }));
const FilesPanel = lazyPanel(async () => ({ default: (await import("./FilesPanel")).FilesPanel }));

function InboxNode() {
  const ctx = usePanelActions();
  return (
    <InboxPanel
      onOpenAgent={(id) => ctx.openTerm({ id, name: id })}
    />
  );
}

function HistoryNode() {
  const ctx = usePanelActions();
  return <HistoryPanel onOpenEdge={(id) => ctx.openEdgeDetail(id)} />;
}

/** Every tool panel, renderable inside a canvas node — Deska "Add to
 * board". The panel keeps its own UI; the node adds title bar + close. */
export const PANEL_DEFS: Record<string, PanelDef> = {
  bots: { ...PANEL_META.bots, render: () => <BotsPanel /> },
  task: { ...PANEL_META.task, render: id => id ? <TaskWindow id={id} /> : null },
  command: { ...PANEL_META.command, render: () => <CommandCenterPanel /> },
  plan: { ...PANEL_META.plan, render: (panelId) => <PlanPanel panelId={panelId} /> },
  inbox: { ...PANEL_META.inbox, render: () => <InboxNode /> },
  automations: { ...PANEL_META.automations, render: () => <AutomationsPanel /> },
  loops: { ...PANEL_META.loops, render: () => <LoopsPanel /> },
  presets: { ...PANEL_META.presets, render: () => <PresetsPanel /> },
  thread: { ...PANEL_META.thread, render: () => <ThreadPanel /> },
  accounts: { ...PANEL_META.accounts, render: () => <AccountsPanel /> },
  usage: { ...PANEL_META.usage, render: () => <UsagePanel /> },
  memory: { ...PANEL_META.memory, render: () => <MemoryPanel /> },
  prs: { ...PANEL_META.prs, render: () => <GitHubPanel kind="prs" /> },
  issues: { ...PANEL_META.issues, render: () => <GitHubPanel kind="issues" /> },
  actions: { ...PANEL_META.actions, render: () => <GitHubPanel kind="actions" /> },
  notes: { ...PANEL_META.notes, render: () => <NotesPanel /> },
  artifacts: { ...PANEL_META.artifacts, render: () => <ArtifactsPanel /> },
  vault: { ...PANEL_META.vault, render: (panelId) => <VaultPanel panelId={panelId} /> },
  settings: { ...PANEL_META.settings, render: () => <SettingsPanel /> },
  skills: { ...PANEL_META.skills, render: () => <SkillsPanel /> },
  history: { ...PANEL_META.history, render: () => <HistoryNode /> },
  sc: { ...PANEL_META.sc, render: () => <SourceControlPanel /> },
  review: { ...PANEL_META.review, render: () => <ReviewPanel /> },
  tickets: { ...PANEL_META.tickets, render: () => <DevTicketsPanel /> },
  explorer: { ...PANEL_META.explorer, render: () => <RepoExplorerPanel /> },
  files: { ...PANEL_META.files, render: () => <FilesPanel /> },
};
