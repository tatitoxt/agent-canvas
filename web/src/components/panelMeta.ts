/** Panel metadata shared between the store (which sizes/places panel cards
 * and must not import React components) and panelRegistry (which adds the
 * render functions). Keep titles/sizes/icons here, single source. */
export interface PanelMeta {
  title: string;
  icon?: string;
  img?: string;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}

export const PANEL_META: Record<string, PanelMeta> = {
  bots: { title: "Bots", icon: "bot", w: 460, h: 520, minW: 320, minH: 250 },
  task: { title: "New task", icon: "newtask", w: 520, h: 374, minW: 310, minH: 212 },
  command: { title: "Command Center", icon: "panels", w: 400, h: 520, minW: 300, minH: 260 },
  plan: { title: "Plan", icon: "plan", w: 920, h: 590, minW: 560, minH: 360 },
  inbox: { title: "Inbox", icon: "bell", w: 320, h: 440 },
  automations: { title: "Automations", icon: "zap", w: 340, h: 440 },
  loops: { title: "Loops", icon: "loops", w: 320, h: 400 },
  presets: { title: "Presets", icon: "presets", w: 320, h: 400 },
  thread: { title: "Thread", icon: "thread", w: 340, h: 460 },
  accounts: { title: "Accounts", icon: "accounts", w: 320, h: 400 },
  usage: { title: "Mission Map", icon: "mission-map", w: 420, h: 500 },
  memory: { title: "Memory", icon: "memory", w: 320, h: 420 },
  prs: { title: "Pull requests", icon: "github", w: 360, h: 440 },
  issues: { title: "Issues", icon: "issue-open", w: 360, h: 440 },
  actions: { title: "GitHub Actions", icon: "github", w: 380, h: 460 },
  notes: { title: "Board Notes", icon: "ticket", w: 320, h: 420 },
  artifacts: { title: "Artifacts", icon: "artifacts", w: 360, h: 440 },
  vault: { title: "Vault Explorer", img: "/obsidian.svg", w: 680, h: 520, minW: 320, minH: 280 },
  settings: { title: "Settings", icon: "settings", w: 1080, h: 680, minW: 380, minH: 340 },
  skills: { title: "Skills", icon: "skills", w: 340, h: 440 },
  history: { title: "Tasks", icon: "tasks", w: 360, h: 440 },
  sc: { title: "Source Control", icon: "git", w: 340, h: 440 },
  review: { title: "Review", icon: "pr", w: 620, h: 520, minW: 380, minH: 320 },
  explorer: { title: "Code Editor", icon: "code", w: 700, h: 520, minW: 460, minH: 320 },
  files: { title: "Files", icon: "files", w: 420, h: 480, minW: 300, minH: 220 },
  tickets: { title: "Clave Tickets", icon: "ticket", w: 380, h: 460 },
};
