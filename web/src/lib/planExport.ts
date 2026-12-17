import type { PlanTaskEvent, PlanTaskState, SnapshotArtifact, SnapshotPlanTask } from "../daemon/client";
import { layoutPlanGraph } from "./planGraph";

export type PlanExportTask = SnapshotPlanTask & { events?: PlanTaskEvent[] };

export type PlanExportInput = {
  boardId: string;
  boardName?: string | null;
  tasks: PlanExportTask[];
  artifacts: Record<string, SnapshotArtifact>;
  agents: Record<string, { name?: string | null }>;
  workspaces: Record<string, { name?: string | null }>;
  /** artifact id → trusted image data URL already fetched through the authenticated asset path. */
  evidenceAssets: Record<string, string>;
  generatedAt?: Date;
};

export const PLAN_EXPORT_MAX_TEXT_CHARS = 50_000;
export const PLAN_EXPORT_MAX_EVENTS_PER_TASK = 100;
export const PLAN_EXPORT_MAX_EVIDENCE_BYTES = 24 * 1024 * 1024;

const STATE_ORDER: PlanTaskState[] = ["proposed", "todo", "doing", "review", "done", "rejected"];
const STATE_LABEL: Record<PlanTaskState, string> = {
  proposed: "Proposed",
  todo: "Ready queue",
  doing: "Doing",
  review: "Review",
  done: "Done",
  rejected: "Rejected",
};

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clampText(value: string | null | undefined, max = PLAN_EXPORT_MAX_TEXT_CHARS): string {
  if (!value) return "";
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n\n[truncated in export — original length ${value.length} characters]`;
}

function taskKey(task: SnapshotPlanTask): string {
  return task.task_key || `#${task.id}`;
}

function shortTime(value?: string | null): string {
  if (!value) return "—";
  return value.replace("T", " ").replace(/\.\d+Z?$/, "").replace(/Z$/, " UTC");
}

function autonomyLabel(value: SnapshotPlanTask["autonomy"]): string {
  if (value === "yolo") return "YOLO chain";
  if (value === "stop_before") return "stop before this";
  return "default review policy";
}

function safeImageDataUrl(value: string | undefined): string | null {
  if (!value) return null;
  return /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(value) ? value : null;
}

function textSection(label: string, value: string | null | undefined): string {
  if (!value?.trim()) return "";
  return `<section class="task-section"><h4>${escapeHtml(label)}</h4><div class="prose">${escapeHtml(clampText(value))}</div></section>`;
}

function artifactHtml(
  artifactId: string,
  artifact: SnapshotArtifact | undefined,
  evidenceAssets: Record<string, string>,
): string {
  if (!artifact) {
    return `<div class="artifact missing"><strong>${escapeHtml(artifactId)}</strong><span>Artifact metadata is not visible in this export.</span></div>`;
  }
  const asset = safeImageDataUrl(evidenceAssets[artifactId]);
  const meta = [
    escapeHtml(artifact.kind),
    artifact.agent_name ? escapeHtml(artifact.agent_name) : "",
    escapeHtml(shortTime(artifact.created_at)),
  ].filter(Boolean).join(" · ");
  const title = escapeHtml(artifact.title);
  if (artifact.has_blob) {
    return `<figure class="artifact image-evidence">
      ${asset ? `<img src="${asset}" alt="${title}" loading="lazy" />` : `<div class="asset-missing">Image bytes are unavailable in this export.</div>`}
      <figcaption><strong>${title}</strong><span>${meta}</span></figcaption>
    </figure>`;
  }
  const path = artifact.path ? `<div class="artifact-path">${escapeHtml(artifact.path)}</div>` : "";
  const text = artifact.text
    ? `<details class="artifact-text"><summary>Read text evidence</summary><pre>${escapeHtml(clampText(artifact.text))}</pre></details>`
    : "";
  return `<div class="artifact"><strong>${title}</strong><span>${meta}</span>${path}${text}</div>`;
}

function taskHtml(task: PlanExportTask, input: PlanExportInput, byId: Map<number, PlanExportTask>): string {
  const workspace = task.workspace_id ? input.workspaces[task.workspace_id]?.name || task.workspace_id : "Board";
  const agent = task.agent_id ? input.agents[task.agent_id]?.name || task.agent_id : "unassigned";
  const depends = task.depends_on.length
    ? `<ul>${task.depends_on.map((id) => {
      const dependency = byId.get(id);
      return `<li>${dependency ? `<a class="dependency-link" href="#task-${dependency.id}">${escapeHtml(taskKey(dependency))} — ${escapeHtml(dependency.title)}</a>` : `#${id}`}</li>`;
    }).join("")}</ul>`
    : `<div class="muted">No upstream dependencies.</div>`;
  const evidence = task.artifact_ids.length
    ? `<section class="task-section evidence"><h4>Evidence</h4>${task.artifact_ids.map((id) => artifactHtml(id, input.artifacts[id], input.evidenceAssets)).join("")}</section>`
    : "";
  const allEvents = task.events ?? [];
  const visibleEvents = allEvents.slice(-PLAN_EXPORT_MAX_EVENTS_PER_TASK);
  const omittedEvents = allEvents.length - visibleEvents.length;
  const events = visibleEvents.length
    ? `<details class="audit"><summary>Audit trail · ${allEvents.length}</summary>${omittedEvents > 0 ? `<div class="muted">Oldest ${omittedEvents} events omitted from this static export.</div>` : ""}<ol>${visibleEvents.map((event) => `<li><strong>${escapeHtml(event.kind)}</strong><span>${escapeHtml(event.actor)} · ${escapeHtml(shortTime(event.created_at))}</span><div>${escapeHtml(clampText(event.body, 10_000))}</div></li>`).join("")}</ol></details>`
    : "";
  const blocked = task.blocked_by.length
    ? `<div class="blocked-note">Waiting on ${task.blocked_by.length} unfinished upstream task${task.blocked_by.length === 1 ? "" : "s"}.</div>`
    : "";

  return `<article class="task state-${escapeHtml(task.state)}" id="task-${task.id}">
    <div class="task-top"><span class="state-pill">${escapeHtml(STATE_LABEL[task.state])}</span><span class="task-key">${escapeHtml(taskKey(task))}</span></div>
    <h3>${escapeHtml(task.title)}</h3>
    <div class="meta">
      <span>${escapeHtml(agent)}</span>
      <span>${escapeHtml(workspace)}</span>
      <span>priority ${task.priority}</span>
      <span>${escapeHtml(autonomyLabel(task.autonomy))}</span>
      <span>updated ${escapeHtml(shortTime(task.updated_at))}</span>
    </div>
    ${blocked}
    ${textSection("Brief", task.brief)}
    ${textSection("Waiting for you", task.pending_question)}
    ${textSection("Finish summary", task.finish_summary)}
    ${textSection("Rejected because", task.rejected_reason)}
    <section class="task-section"><h4>Depends on</h4>${depends}</section>
    ${evidence}
    ${events}
  </article>`;
}

/** Build a self-contained static HTML snapshot. Everything user-controlled is
 * escaped; the file intentionally contains no application JavaScript. */
export function buildPlanHtml(input: PlanExportInput): string {
  const generatedAt = input.generatedAt ?? new Date();
  const tasks = [...input.tasks].sort((a, b) => b.priority - a.priority || a.id - b.id);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const counts = new Map<PlanTaskState, number>(STATE_ORDER.map((state) => [state, 0]));
  for (const task of tasks) counts.set(task.state, (counts.get(task.state) ?? 0) + 1);
  const ready = tasks.filter((task) => task.state === "todo" && task.ready).length;
  const waiting = tasks.filter((task) => task.pending_question).length;
  const evidenceCount = tasks.reduce((count, task) => count + task.artifact_ids.length, 0);
  const title = `Plan export — ${input.boardName || input.boardId}`;
  const laneLabel = (workspaceId: string | null) => workspaceId ? input.workspaces[workspaceId]?.name || workspaceId : "Board";
  const graph = layoutPlanGraph(tasks, laneLabel);
  const graphSection = tasks.length ? `<section class="state-section graph-section"><h2>Dependency graph<span>${graph.edges.length} edge${graph.edges.length === 1 ? "" : "s"}</span></h2>
    <div class="graph-scroll"><div class="graph-canvas" style="width:${graph.width}px;height:${graph.height}px">
      ${graph.lanes.map((lane) => `<div class="graph-lane" style="top:${lane.y}px;height:${lane.height}px"><span>${escapeHtml(lane.label)}</span></div>`).join("")}
      <svg width="${graph.width}" height="${graph.height}" aria-hidden="true">${graph.edges.map((edge) => `<path class="graph-edge${edge.redundant ? " redundant" : ""}" d="${edge.path}" />`).join("")}</svg>
      ${graph.nodes.map((node) => `<a href="#task-${node.task.id}" class="graph-node state-${escapeHtml(node.task.state)}" style="left:${node.x}px;top:${node.y}px"><span class="graph-node-title">${escapeHtml(node.task.title)}</span><span class="graph-node-meta">${escapeHtml(taskKey(node.task))} · ${escapeHtml(STATE_LABEL[node.task.state])}</span></a>`).join("")}
    </div></div>
  </section>` : "";
  const sections = STATE_ORDER.map((state) => {
    const column = tasks.filter((task) => task.state === state);
    if (!column.length) return "";
    return `<section class="state-section"><h2>${escapeHtml(STATE_LABEL[state])}<span>${column.length}</span></h2><div class="task-list">${column.map((task) => taskHtml(task, input, byId)).join("\n")}</div></section>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark;--bg:#090b10;--panel:#111720;--panel2:#151c27;--edge:#293242;--text:#e7edf5;--muted:#93a0b3;--accent:#9fc8ff;--ready:#8fd3a7;--doing:#a8c7fa;--review:#e8c780;--done:#9dd7b2;--rejected:#e39a9a}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 20% -10%,#182236 0,#090b10 42rem);color:var(--text);font:14px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:1180px;margin:0 auto;padding:48px 28px 72px}header{margin-bottom:34px;padding:28px;border:1px solid var(--edge);border-radius:24px;background:linear-gradient(145deg,rgba(21,28,39,.92),rgba(13,18,26,.86));box-shadow:0 24px 80px rgba(0,0,0,.34)}h1{font-size:clamp(30px,5vw,54px);line-height:1;margin:0 0 14px;letter-spacing:-.045em}h2{display:flex;align-items:center;gap:10px;font-size:18px;margin:34px 0 12px}h2 span{font-size:12px;color:var(--muted);border:1px solid var(--edge);border-radius:999px;padding:2px 8px}h3{font-size:17px;line-height:1.3;margin:8px 0 10px;letter-spacing:-.015em}h4{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 7px}.subtitle{color:var(--muted);max-width:760px}.summary{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}.summary span,.meta span{border:1px solid var(--edge);background:rgba(255,255,255,.025);border-radius:999px;padding:4px 9px;color:var(--muted);font-size:12px}.notice{margin-top:16px;color:#b8c2d2;font-size:12px}.task-list{display:grid;gap:14px}.task{border:1px solid var(--edge);border-radius:18px;background:linear-gradient(180deg,rgba(21,28,39,.94),rgba(14,19,28,.94));padding:18px;box-shadow:0 16px 48px rgba(0,0,0,.22);overflow:hidden}.task-top{display:flex;justify-content:space-between;gap:12px;align-items:center}.state-pill{font-size:11px;text-transform:uppercase;letter-spacing:.08em;border-radius:999px;padding:3px 8px;border:1px solid var(--edge);color:var(--muted)}.state-todo .state-pill{color:var(--ready)}.state-doing .state-pill{color:var(--doing)}.state-review .state-pill{color:var(--review)}.state-done .state-pill{color:var(--done)}.state-rejected .state-pill{color:var(--rejected)}.task-key{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);font-size:12px}.meta{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}.blocked-note{margin:0 0 12px;padding:8px 10px;border-radius:10px;background:rgba(232,199,128,.08);color:#e4c98d;font-size:12px}.task-section{margin-top:14px;padding-top:13px;border-top:1px solid rgba(255,255,255,.06)}.prose,pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#cbd5e2}pre{margin:8px 0 0;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:520px;overflow:auto}.muted{color:var(--muted)}ul{margin:0;padding-left:20px;color:#cbd5e2}.graph-scroll{overflow:auto;max-width:100%;border:1px solid var(--edge);border-radius:18px;background:rgba(4,7,12,.42)}.graph-canvas{position:relative;min-width:100%}.graph-lane{position:absolute;left:0;right:0;border-top:1px solid rgba(255,255,255,.055);pointer-events:none}.graph-lane span{position:absolute;left:10px;top:6px;color:var(--muted);font-size:10px;letter-spacing:.06em;text-transform:uppercase}.graph-canvas svg{position:absolute;inset:0}.dependency-link{color:var(--accent);text-decoration:none}.dependency-link:hover{text-decoration:underline}.dependency-link:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}.graph-edge{fill:none;stroke:#667690;stroke-width:1.35;opacity:.72}.graph-edge.redundant{opacity:.24;stroke-dasharray:4 5}.graph-node{position:absolute;width:218px;height:86px;display:flex;flex-direction:column;justify-content:space-between;gap:8px;padding:12px;border:1px solid var(--edge);border-radius:14px;background:linear-gradient(180deg,rgba(25,33,45,.97),rgba(15,21,30,.97));color:var(--text);text-decoration:none;box-shadow:0 10px 28px rgba(0,0,0,.24)}.graph-node:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.graph-node-title{font-weight:620;line-height:1.25;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.graph-node-meta{color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.graph-node.state-todo{border-color:rgba(143,211,167,.42)}.graph-node.state-doing{border-color:rgba(168,199,250,.42)}.graph-node.state-review{border-color:rgba(232,199,128,.42)}.graph-node.state-done{border-color:rgba(157,215,178,.36)}.graph-node.state-rejected{border-color:rgba(227,154,154,.42)}.artifact{margin:10px 0;padding:11px;border:1px solid rgba(255,255,255,.07);border-radius:13px;background:rgba(255,255,255,.025)}.artifact strong{display:block}.artifact span{display:block;color:var(--muted);font-size:12px;margin-top:2px}.artifact-path{margin-top:6px;color:var(--muted);font:11px ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}.image-evidence{padding:8px}.image-evidence img{display:block;width:100%;max-height:720px;object-fit:contain;border-radius:10px;background:#05070a;border:1px solid rgba(255,255,255,.06)}.image-evidence figcaption{padding:8px 3px 2px}.asset-missing{padding:28px;text-align:center;color:var(--muted);border:1px dashed var(--edge);border-radius:10px}.artifact-text summary,.audit summary{cursor:pointer;color:var(--accent);font-size:12px}.audit{margin-top:14px;padding-top:13px;border-top:1px solid rgba(255,255,255,.06)}.audit ol{margin:10px 0 0;padding-left:20px}.audit li{margin:0 0 12px;color:#cbd5e2}.audit li span{display:block;color:var(--muted);font-size:11px}.audit li div{white-space:pre-wrap;overflow-wrap:anywhere}footer{margin-top:42px;color:var(--muted);font-size:12px;text-align:center}@media(max-width:700px){main{padding:24px 12px 48px}header{padding:20px;border-radius:18px}.task{padding:14px}}@media print{:root{color-scheme:light}body{background:white;color:#111}.task,header{box-shadow:none;background:white;border-color:#ddd}.prose,pre,ul,.audit li{color:#222}.subtitle,.muted,.meta span,.summary span,footer{color:#555}.task{break-inside:avoid}}
</style>
</head>
<body>
<main>
<header>
  <h1>${escapeHtml(title)}</h1>
  <div class="subtitle">Read-only Plan-DAG snapshot generated ${escapeHtml(generatedAt.toISOString())}. SQLite/canvasd remains the source of truth; this file is evidence for review and sharing, not an editable plan.</div>
  <div class="summary">
    <span>${tasks.length} tasks</span><span>${ready} ready</span><span>${waiting} waiting for a person</span><span>${evidenceCount} evidence item${evidenceCount === 1 ? "" : "s"}</span>${STATE_ORDER.map((state) => `<span>${escapeHtml(STATE_LABEL[state])}: ${counts.get(state) ?? 0}</span>`).join("")}
  </div>
  <div class="notice">Review sensitive local paths, credentials or private output before sharing this export. Visual evidence is embedded only when it was visible to the exporting operator.</div>
</header>
${graphSection}
${sections || `<section class="state-section"><h2>Empty plan</h2><div class="muted">No tasks were visible in this board when the export was generated.</div></section>`}
<footer>Generated by Agent Canvas · static read-only HTML · no scripts</footer>
</main>
</body>
</html>
`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("could not encode evidence"));
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
}

/** Fetch object-url image evidence in parallel, then keep only what fits the
 * self-contained export budget. Missing/private evidence stays as metadata. */
export async function collectEvidenceAssets(
  artifactIds: string[],
  loadObjectUrl: (artifactId: string) => Promise<string>,
  maxBytes = PLAN_EXPORT_MAX_EVIDENCE_BYTES,
): Promise<Record<string, string>> {
  const uniqueIds = [...new Set(artifactIds)];
  const assets: Record<string, string> = {};
  let total = 0;
  // Bounded parallelism: evidence objects can be 5 MiB each, so fetching an
  // unbounded plan in one Promise.all would multiply memory before the cap can
  // help. Four concurrent reads keep export responsive without a large spike.
  for (let index = 0; index < uniqueIds.length && total < maxBytes; index += 4) {
    const loaded = await Promise.all(uniqueIds.slice(index, index + 4).map(async (artifactId) => {
      let objectUrl: string | null = null;
      try {
        objectUrl = await loadObjectUrl(artifactId);
        const response = await fetch(objectUrl);
        if (!response.ok) return null;
        const blob = await response.blob();
        const dataUrl = await blobToDataUrl(blob);
        return { artifactId, size: dataUrl.length, dataUrl };
      } catch {
        return null;
      } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      }
    }));
    for (const item of loaded) {
      if (!item || total + item.size > maxBytes) continue;
      total += item.size;
      assets[item.artifactId] = item.dataUrl;
    }
  }
  return assets;
}

export function downloadTextFile(filename: string, text: string, mime = "text/html") {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function planExportFilename(boardId: string, now = new Date()): string {
  const safeBoard = boardId.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "") || "board";
  return `agent-canvas-plan-${safeBoard}-${now.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.html`;
}
