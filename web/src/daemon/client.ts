import { uuidV4 } from "../lib/uuid";
import type { Bot, BotAction, BotData } from "../store/bots";
// Typed WebSocket client for canvasd.
// Control frames: JSON text. PTY frames: binary [id_len][id][payload].

import { bytesToHex } from "@noble/hashes/utils";
import { sha256 } from "@noble/hashes/sha256";

export type AdapterCapabilities = {
  input: "terminal_pty" | "acp_prompt";
  restore: "exact_session" | "latest_in_worktree" | "provider_continuation" | "none";
  output: "terminal_scrollback" | "structured_acp";
};

export type SessionDescriptor = {
  provider: string;
  adapter_version: number;
  session_id?: string | null;
  strategy: string;
  capabilities?: AdapterCapabilities;
};

export type AcpPermissionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export type AcpPermissionOption = {
  option_id: string;
  name: string;
  kind: AcpPermissionKind;
};

export type AcpPermissionRequest = {
  agent_id: string;
  permission_id: number;
  session_id: string;
  tool_call_id: string;
  title: string;
  detail?: string | null;
  options: AcpPermissionOption[];
};

export type CoordinatorInputStatus = "written" | "held" | "denied" | "rejected" | "unconfirmed";
export type CoordinatorInputResult = { status: CoordinatorInputStatus; message?: string };
export type SnapshotCoordinatorInput = {
  request_id: string;
  agent_id: string;
  board_id: string;
  status: Exclude<CoordinatorInputStatus, "unconfirmed"> | "pending";
};

export type AgentThread = {
  thread_id: string;
  agent_id: string;
  canvas_id: string;
  board_id: string;
  workspace_id?: string | null;
  worktree: string;
  provider?: string | null;
  session_ref?: string | null;
  title: string;
  state: string;
  origin_thread_id?: string | null;
  created_at: string;
  updated_at: string;
};

export type ThreadEvent = {
  event_id: string;
  thread_id: string;
  seq: number;
  kind: string;
  author: string;
  body: string;
  request_id?: string | null;
  metadata?: Record<string, unknown>;
  created_at: string;
};

export type ThreadEventsData = {
  thread?: AgentThread | null;
  events: ThreadEvent[];
};

export const COORDINATOR_INPUT_TIMEOUT_MS = 5_000;
const VAULT_WRITE_WS_SAFE_TEXT_BYTES = 1024 * 1024;
const VAULT_WRITE_HTTP_MAX_BYTES = 64 * 1024 * 1024;

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  // canvasd can serve the board to another LAN device over plain http, where
  // WebCrypto is unavailable. Conflict protection must not silently degrade
  // there; the noble implementation produces the same digest.
  return bytesToHex(sha256(bytes));
}

export function coordinatorInputRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `coordinator-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Build the official Obsidian `open` URI. Absolute paths avoid depending on
 * a vault basename that may be duplicated on the same machine. */
export function obsidianOpenUri(vaultDir: string, path: string): string {
  const root = vaultDir.replace(/[\\/]+$/, "");
  const windows = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\");
  const separator = windows ? "\\" : "/";
  const relative = path.replace(/^[\\/]+/, "").split(/[\\/]+/).filter(Boolean).join(separator);
  const absolute = relative ? `${root}${separator}${relative}` : root;
  return `obsidian://open?path=${encodeURIComponent(absolute)}`;
}

export function encodePtyInput(bytes: Uint8Array): string {
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

export function parseCoordinatorInputResult(value: unknown): CoordinatorInputResult {
  if (value && typeof value === "object" && "status" in value) {
    const { status } = value;
    if (status === "written" || status === "held" || status === "denied" || status === "rejected" || status === "unconfirmed") {
      return "message" in value && typeof value.message === "string"
        ? { status, message: value.message }
        : { status };
    }
  }
  return { status: "unconfirmed", message: "The terminal did not return a valid receipt." };
}

export type DirtyPath = {
  path: string;
  original_path?: string;
  index_status: string;
  worktree_status: string;
};

export type SnapshotAgent = {
  agent_id: string;
  name: string;
  command: string;
  worktree: string;
  /** Repository root containing the worktree, when the daemon supports it. */
  repo?: string;
  status: string;
  status_source?: "process" | "canvas" | "heuristic" | "hook" | "stored";
  paused?: boolean;
  permission?: string;
  workspace_id?: string | null;
  board_id?: string | null;
    fallback_from?: string | null;
  account_label?: string | null;
  /** PTY output bytes captured to disk. */
  output_bytes?: number;
  usage?: AgentUsage | null;
  /** Diff state replayed so fresh clients aren't stuck on "clean". */
  files?: number;
  paths?: string[];
  /** Porcelain status details aligned with `paths` when supported. */
  path_details?: DirtyPath[];
  branch?: string;
  /** Exited + worktree intact — the board offers one-click respawn. */
  resumable?: boolean;
  /** Bot-launched terminal whose output is operator-only. */
  private?: boolean;
  session?: SessionDescriptor | null;
};

export type SnapshotArtifact = {
  artifact_id: string;
  board_id: string;
  agent_id?: string | null;
  agent_name?: string | null;
  kind: string;
  title: string;
  path?: string | null;
  text?: string | null;
  created_at: string;
  mime?: string | null;
  has_blob?: boolean;
};

export type SnapshotNote = {
  note_id: string;
  board_id: string;
  col: string;
  text: string;
  pos: number;
};

export type PlanTaskState = "proposed" | "todo" | "doing" | "review" | "done" | "rejected";
export type PlanTaskAutonomy = "review" | "yolo" | "stop_before";

export type SnapshotPlanTask = {
  id: number;
  board_id: string;
  workspace_id?: string | null;
  task_key?: string | null;
  title: string;
  brief: string;
  state: PlanTaskState;
  autonomy: PlanTaskAutonomy;
  priority: number;
  agent_id?: string | null;
  pending_question?: string | null;
  finish_summary?: string | null;
  rejected_reason?: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  depends_on: number[];
  blocked_by: number[];
  ready: boolean;
  artifact_ids: string[];
  /** Embedded only by explicit include_events reads; ordinary snapshots omit them. */
  events?: PlanTaskEvent[];
};

export type PlanTaskEvent = {
  id: number;
  task_id: number;
  kind: string;
  actor: string;
  body: string;
  created_at: string;
};

export type PlanTaskData = {
  artifacts?: SnapshotArtifact[];
  tasks?: SnapshotPlanTask[];
  detail?: { task: SnapshotPlanTask; events: PlanTaskEvent[] } | null;
  created?: number[];
};

export type PlanTaskAction =
  | { op: "list"; board_id: string; state?: PlanTaskState | null; include_events?: boolean }
  | { op: "ready"; board_id: string }
  | { op: "show"; task_id: number }
  | {
      op: "propose";
      board_id: string;
      title: string;
      brief?: string;
      task_key?: string | null;
      depends_on?: Array<number | string>;
      workspace_id?: string | null;
      priority?: number;
      autonomy?: PlanTaskAutonomy;
    }
  | {
      op: "batch";
      board_id: string;
      tasks: Array<{
        title: string;
        brief?: string;
        task_key?: string | null;
        depends_on?: Array<number | string>;
        workspace_id?: string | null;
        priority?: number;
        autonomy?: PlanTaskAutonomy;
      }>;
    }
  | { op: "start"; task_id: number; agent_id?: string | null }
  | { op: "set_state"; task_id: number; state: PlanTaskState; reason?: string | null }
  | { op: "set_autonomy"; task_id: number; autonomy: PlanTaskAutonomy }
  | { op: "set_dependencies"; task_id: number; depends_on: Array<number | string>; expected_depends_on?: Array<number | string> }
  | { op: "add_dependencies"; task_id: number; depends_on: Array<number | string> }
  | { op: "note"; task_id: number; body: string }
  | { op: "ask"; task_id: number; question: string }
  | { op: "answer"; task_id: number; answer: string; expected_question?: string | null }
  | { op: "finish"; task_id: number; summary: string }
  | {
      op: "attach";
      task_id: number;
      kind: string;
      title: string;
      path?: string | null;
      text?: string | null;
      mime?: string | null;
      data_base64?: string | null;
    };


export type SnapshotMemoryCard = {
  card_id: string;
  scope_id: string;
  category: string;
  title: string;
  content: string;
  targets: string[];
};

export type SnapshotAccount = {
  account_id: string;
  cli: string;
  label: string;
  /** Optional env var that points the CLI at the account's config dir
   * (overrides the built-in key — for CLIs `account_env_key` doesn't know). */
  env?: string | null;
};

export type AgentUsage = { input_tokens: number; output_tokens: number };

export type ObsidianBridgeState = {
  protocol?: number;
  plugin?: string;
  version?: string;
  vaultName?: string;
  heartbeatAt?: string;
  reason?: string;
  activeFile?: string | null;
  capabilities?: string[];
  lastVaultEvent?: { kind?: string; path?: string; oldPath?: string; at?: string } | null;
  lastCommand?: { id?: string; type?: string; ok?: boolean; error?: string; at?: string } | null;
};

export type ObsidianBridgeGraph = {
  updatedAt?: string | null;
  nodes: string[];
  edges: [string, string][];
  truncated?: boolean;
};

export type ObsidianBridgeAck = {
  protocol?: number;
  id: string;
  type?: string;
  ok: boolean;
  error?: string;
  result?: Record<string, unknown>;
  activeFile?: string | null;
  at?: string;
};

export type GitShipTarget = "commit" | "push" | "pr";

export type GitShipResult = {
  request_id?: string | null;
  agent_id: string;
  target: string;
  success: boolean;
  stage: string;
  committed: boolean;
  pushed: boolean;
  output: string;
  commit_sha?: string | null;
  pr_url?: string | null;
  remaining_paths?: string[] | null;
  error?: string | null;
};

export type ConnectorRecord = {
  id: string;
  service: string;
  label: string;
  external_account?: string | null;
  scopes: string[];
  state: string;
  created_at: string;
  updated_at: string;
  last_used_at?: string | null;
};

export type ConnectorGrant = {
  id: string;
  connector_id: string;
  capability: string;
  resource: string;
  holder_kind: string;
  holder_id: string;
  board_id: string;
  mode: string;
  expires_at?: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
};

export type ConnectorAuditEvent = {
  id: string;
  connector_id?: string | null;
  grant_id?: string | null;
  agent_id?: string | null;
  board_id: string;
  capability: string;
  resource?: string | null;
  status: string;
  detail?: string | null;
  created_at: string;
};

export type ConnectorInventory = {
  connectors: ConnectorRecord[];
  grants: ConnectorGrant[];
  audit: ConnectorAuditEvent[];
};

export type SlackPostResult = {
  request_id: string;
  success: boolean;
  connector_id?: string | null;
  channel: string;
  ts?: string | null;
  agent_id?: string | null;
  error?: string | null;
};

export type ForkOutputResult = {
  request_id?: string | null;
  agent_id: string;
  forked_agent_id?: string | null;
  success: boolean;
  output: string;
  error?: string | null;
};

export type ForkConversationResult = ForkOutputResult & {
  fork_mode?: "provider_exact" | "context_seed" | string | null;
};

export type WebPreviewCaptureResult = {
  request_id?: string | null;
  url: string;
  success: boolean;
  artifact_id?: string | null;
  path?: string | null;
  width?: number | null;
  height?: number | null;
  byte_len?: number | null;
  error?: string | null;
};

export type ServerMsg =
  | { type: "spawn_failed"; name: string; message: string }
  | { type: "bots"; request_id: string; data: BotData | null; error: string | null }
  | { type: "bots_changed"; board_id: string }
  | {
      type: "plan_tasks";
      request_id: string;
      agent_id?: string | null;
      data: PlanTaskData | null;
      error: string | null;
    }
  | { type: "plan_tasks_changed"; board_id: string; tasks: SnapshotPlanTask[] }
  | { type: "task_branches"; request_id: string; branches: string[]; error?: string }
  | { type: "connector_list_result"; request_id: string; board_id: string; connectors: ConnectorRecord[]; grants: ConnectorGrant[]; audit: ConnectorAuditEvent[]; error?: string | null }
  | { type: "slack_connect_result"; request_id: string; success: boolean; connector?: ConnectorRecord | null; error?: string | null }
  | { type: "connector_grant_result"; request_id: string; success: boolean; grant?: ConnectorGrant | null; error?: string | null }
  | ({ type: "slack_post_result" } & SlackPostResult)
  | { type: "notice"; message: string }
  | { type: "spawned"; agent_id: string; name: string; command?: string; permission?: string; workspace_id?: string | null; board_id?: string | null; fallback_from?: string | null; worktree?: string | null; private?: boolean; session?: SessionDescriptor | null }
  | { type: "workspace_created"; workspace_id: string; name: string; repo: string; board_id?: string | null }
  | { type: "board_created"; board_id: string; name: string }
  | { type: "board_moved"; node_id: string; board_id: string }
  | { type: "node_renamed"; node_id: string; name: string }
  | { type: "permission_changed"; agent_id: string; permission: string }
  | { type: "board_renamed"; board_id: string; name: string }
  | { type: "board_deleted"; board_id: string }
  | { type: "delegation_removed"; edge_id: string }
  | { type: "delegation_rejected"; request_id: string; from: string; name: string; message: string }
  | { type: "workspace_deleted"; workspace_id: string }
  | { type: "diff_detail"; agent_id: string; diff: string }
  | { type: "status"; agent_id: string; status: string; source?: "process" | "canvas" | "heuristic" | "hook" | "stored" }
  | { type: "activity"; agent_id: string; line: string }
  | { type: "usage"; agent_id: string; usage: AgentUsage }
  | { type: "diff"; agent_id: string; files: number; paths?: string[]; path_details?: DirtyPath[]; branch?: string }
  | { type: "error"; agent_id: string | null; message: string }
  | { type: "agent_control_result"; agent_id: string | null; action: string; affected: number }
  | { type: "agent_processes_paused" | "agent_processes_resumed"; count: number }
  | { type: "pty_resized"; agent_id: string; request_id: string }
  | { type: "needs_approval"; agent_id: string; line: string }
  | { type: "approval_resolved"; agent_id: string; approved: boolean }
  | { type: "acp_permission_needed"; request: AcpPermissionRequest }
  | { type: "acp_permission_resolved"; agent_id: string; permission_id: number; decision: string }
  | { type: "acp_permission_decision_failed"; agent_id: string; permission_id: number; pending: boolean; message: string }
  | { type: "approval_failed"; agent_id: string; pending: boolean; message: string }
  | { type: "needs_attention"; agent_id: string; reason: string }
  | { type: "automation_saved"; automation: AutomationDef }
  | { type: "automation_ran"; automation_id: string; last_run_at?: string | null; next_run_at?: string | null }
  | { type: "automation_deleted"; automation_id: string }
  | { type: "loop_saved"; l: LoopDef }
  | { type: "loop_deleted"; loop_id: string }
  | { type: "account_created"; account_id: string; cli: string; label: string; env?: string | null }
  | { type: "account_deleted"; account_id: string }
  | { type: "memory"; node_id: string; text: string }
  | { type: "vault_write_result"; request_id: string; path: string; success: boolean; error?: string | null }
  | { type: "vault_mutation_result"; request_id: string; operation: "delete" | "rename"; path: string; new_path?: string | null; success: boolean; error?: string | null }
  | { type: "session_digest"; board_id: string; text: string }
  | { type: "vault_asset_saved"; request_id?: string | null; path: string }
  | { type: "vault_asset_failed"; request_id?: string | null; message: string }
  | { type: "memory_write_result"; request_id: string; node_id: string; success: boolean; error?: string | null }
  | { type: "memory_cards"; scope_id: string; cards: SnapshotMemoryCard[] }
  | { type: "memory_cards_write_result"; request_id: string; scope_id: string; success: boolean; error?: string | null }
  | { type: "note_upserted"; note: SnapshotNote }
  | { type: "snapshot_notes_recovered"; boards: { board_id: string; name: string }[]; notes: SnapshotNote[]; artifacts?: SnapshotArtifact[] }
  | { type: "note_deleted"; note_id: string }
  | { type: "artifact_created"; artifact: SnapshotArtifact }
  | { type: "artifact_deleted"; artifact_id: string }
  | { type: "git_pushed"; agent_id: string; output: string }
  | ({ type: "git_ship_result" } & GitShipResult)
  | ({ type: "fork_output_result" } & ForkOutputResult)
  | ({ type: "fork_conversation_result" } & ForkConversationResult)
  | ({ type: "web_preview_capture_result" } & WebPreviewCaptureResult)
  | { type: "studio_doc_md"; text: string }
  | { type: "vault_listing"; dir: string; entries: string[] }
  | { type: "vault_list_result"; dir: string; request_id: string; entries: string[] | null; error: string | null }
  | { type: "repo_listing"; dir: string; entries: string[] }
  | { type: "repo_file"; dir: string; path: string; text: string }
  | { type: "vault_file"; dir?: string | null; path: string; text: string }
  | { type: "vault_file_changed"; dir?: string | null; path: string; size: number; sha256: string }
  | { type: "vault_read_result"; request_id: string; dir: string; path: string; text: string | null; error: string | null }
  | { type: "vault_peeked"; dir?: string | null; path: string; text: string; sha256?: string | null }
  | { type: "vault_asset_data"; dir?: string | null; path: string; mime: string; data: string; encoding?: "base64" | "url" }
  | { type: "vault_hits"; dir: string; query: string; hits: { path: string; line: number; text: string }[] }
  | { type: "vault_graph"; dir: string; nodes: string[]; edges: [string, string][] }
  | { type: "vault_discovered"; vaults: { name: string; path: string }[] }
  | { type: "obsidian_bridge_installed"; dir: string; version: string }
  | { type: "obsidian_bridge_status"; dir: string; installed: boolean; version?: string | null; state?: ObsidianBridgeState | null; graph?: ObsidianBridgeGraph | null; outbox: ObsidianBridgeAck[] }
  | { type: "obsidian_bridge_command_queued"; dir: string; id: string; command_type: string; path?: string | null }
  | { type: "delegation"; request_id?: string | null; edge_id: string; from: string; to: string; task: string }
  | { type: "delegation_already_accepted"; request_id: string; edge_id: string; from: string; to: string }
  | { type: "delegation_dispatch_uncertain"; request_id: string; from: string; name: string; message: string }
  | { type: "coordinator_input_result"; request_id: string; agent_id: string; status: CoordinatorInputStatus; message?: string | null }
  | { type: "thread_events"; request_id: string; agent_id: string; data?: ThreadEventsData | null; error?: string | null }
  | { type: "thread_cleared"; request_id: string; agent_id: string; deleted: number; error?: string | null }
  | { type: "thread_changed"; agent_id: string }
  | { type: "session_updated"; agent_id: string; session: SessionDescriptor }
  | { type: "delegation_reassigned"; edge_id: string; previous_to: string; to: string }
  | { type: "result"; edge_id: string; summary: string; files?: number }
  | { type: "delegation_failed"; edge_id: string }
  | {
      type: "snapshot";
      bot_access?: boolean;
      /** Additive protocol features let newer clients safely talk to older
       * daemons without waiting for acknowledgements they cannot send. */
      features?: string[];
      canvas_id?: string;
      recovery_backup_file?: string | null;
      boards?: { board_id: string; name: string }[];
      agents: SnapshotAgent[];
      delegations?: SnapshotDelegation[];
      coordinator_input_receipts?: SnapshotCoordinatorInput[];
      threads?: AgentThread[];
      workspaces?: SnapshotWorkspace[];
      layout: Record<string, [number, number]>;
      approvals?: Record<string, string>;
      acp_approvals?: AcpPermissionRequest[];
      automations?: AutomationDef[];
      loops?: LoopDef[];
      accounts?: SnapshotAccount[];
    notes?: SnapshotNote[];
    artifacts?: SnapshotArtifact[];
      plan_tasks?: SnapshotPlanTask[];
      repo_url?: string | null;
      git_availability?: "available" | "missing" | "mac_developer_tools_missing";
      cli_identities?: Record<string, { account?: string | null; model?: string | null; source?: string | null }>;
      cli_availability?: Record<string, boolean>;
    };

export type SnapshotWorkspace = {
  workspace_id: string;
  name: string;
  repo: string;
  board_id?: string | null;
  agent_chain?: string[] | null;
};

export type VaultAssetWriteResult = { path: string; confirmed: boolean };

export type SnapshotDelegation = {
  edge_id: string;
  from: string;
  to: string;
  task: string;
  result?: string | null;
  files?: number;
  state: string;
  created_at?: string | null;
  resolved_at?: string | null;
};

export type AutomationDef = {
  id: string;
  name: string;
  prompt: string;
  command: string;
  workspace_id?: string | null;
  permission: string;
  idle_secs: number;
  on_approval: string;
  last_run_at?: string | null;
  interval_secs?: number | null;
  next_run_at?: string | null;
  account_id?: string | null;
  model?: string | null;
};

/** An autopilot loop: an instruction the daemon re-sends to a console on
 * a trigger — interval, agent-went-idle, or PTY output match. */
export type LoopDef = {
  loop_id: string;
  board_id: string;
  /** agent id or "*" (all live agents on the board) */
  target: string;
  instruction: string;
  /** 'interval' | 'idle' | 'match' */
  trigger: string;
  interval_secs?: number | null;
  pattern?: string | null;
  max_runs?: number | null;
  run_count?: number;
  enabled: boolean;
  last_fired_at?: string | null;
};

export type MobileTokenRecord = {
  token: string;
  scope: "operator" | "observer" | string;
  created_at: string;
  expires_at?: string | null;
  revoked: boolean;
  active: boolean;
};

export type MobileNetworkInfo = {
  bind_host?: string | null;
  port?: number | null;
  exposed: boolean;
  lan_ipv4?: string | null;
  tailscale_ipv4?: string | null;
};

export type Handlers = {
  onControl: (msg: ServerMsg) => void;
  onPty: (agentId: string, bytes: Uint8Array) => void;
  onClose?: () => void;
  /** Transport-level failure the control channel never sees — a rejected
   * Tauri invoke, a socket that refused the write. The board surfaces these
   * as operator-visible notices instead of a silent console.error. */
  onError?: (message: string) => void;
  /** A native spawn invoke can fail before the daemon emits a control event. */
  onSpawnError?: (name: string) => void;
};

export class CanvasClient {
  private botAccess = false;
  private ws: WebSocket;
  private handlers: Handlers;
  private token: string;
  private daemonHost: string;
  private offlineTerminalNoticeShown = false;
  private offlineControlNoticeShown = false;
  private pendingPtyResizes = new Map<string, { cols: number; rows: number }>();
  private pendingCoordinatorInputs = new Map<string, { agentId: string; finish: (result: CoordinatorInputResult) => void }>();
  private pendingVaultAssets = new Map<string, { resolve: (result: VaultAssetWriteResult) => void; reject: (error: Error) => void; timeout: number }>();
  private pendingVaultWrites = new Map<string, { resolve: () => void; reject: (error: Error) => void; timeout: number }>();
  private pendingVaultMutations = new Map<string, { resolve: () => void; reject: (error: Error) => void; timeout: number }>();
  private pendingMemoryWrites = new Map<string, { nodeId: string; text: string; resolve: () => void; reject: (error: Error) => void; timeout: number }>();
  private pendingMemoryCardWrites = new Map<string, { resolve: () => void; reject: (error: Error) => void; timeout: number }>();
  private pendingGitShips = new Map<string, { resolve: (result: GitShipResult) => void; reject: (error: Error) => void; timeout: number }>();
  private pendingForkOutputs = new Map<string, { resolve: (result: ForkOutputResult) => void; reject: (error: Error) => void; timeout: number }>();
  private pendingForkConversations = new Map<string, { resolve: (result: ForkConversationResult) => void; reject: (error: Error) => void; timeout: number }>();
  private pendingWebPreviewCaptures = new Map<string, { resolve: (result: WebPreviewCaptureResult) => void; reject: (error: Error) => void; timeout: number }>();
  private supportsVaultAssetAck = false;
  private supportsVaultWriteAck = false;
  private supportsVaultMutationAck = false;
  supportsVaultListResult = false;
  private supportsVaultWriteConflictCheck = false;
  private supportsVaultWriteDigest = false;
  private supportsVaultWriteHttp = false;
  private supportsVaultReadHttp = false;
  private supportsVaultPeekDigest = false;
  private supportsVaultCreateExclusive = false;
  private supportsMemoryWriteAck = false;
  private supportsMemoryCards = false;
  private supportsObsidianBridge = false;
  private supportsGitShip = false;
  private supportsGitShipPaths = false;
  private supportsForkOutput = false;
  private supportsConversationFork = false;
  private supportsConversationForkBeforeSeq = false;
  private supportsConversationForkCheckpointEvent = false;
  private supportsPlanTaskLaunch = false;
  private supportsBotAtomicLaunch = false;
  private supportsAllBoardBotRuns = false;
  private supportsWebPreviewCapture = false;
  private vaultAssetTokens = 7.5 * 1024 * 1024;
  private vaultContentDigests = new Map<string, string>();
  private vaultPeeksInFlight = new Map<string, number>();
  private vaultAssetTokenAt = performance.now();

  constructor(token: string, handlers: Handlers) {
    this.handlers = handlers;
    this.token = token;
    // Served by canvasd itself (LAN/phone) → ws on the same host. In vite
    // dev the server proxies /ws to the daemon, so the same host works
    // there too; ?daemon=host:port overrides for remote/custom setups.
    const explicitDaemon = new URLSearchParams(location.search).get("daemon");
    const daemon = explicitDaemon ?? location.host;
    this.daemonHost = daemon;
    const wsScheme = location.protocol === "https:" ? "wss" : "ws";
    this.ws = new WebSocket(`${wsScheme}://${daemon}/ws`);
    this.ws.binaryType = "arraybuffer";
    this.ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        const msg = JSON.parse(ev.data) as ServerMsg;
        if (msg.type === "bots") {
          this.botRequests.get(msg.request_id)?.(msg.data, msg.error);
          return;
        }
        if (msg.type === "plan_tasks") {
          this.planTaskRequests.get(msg.request_id)?.(msg.data, msg.error);
          return;
        }
        if (msg.type === "thread_events") {
          const pending = this.threadRequests.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.threadRequests.delete(msg.request_id);
            if (msg.error) pending.reject(new Error(msg.error));
            else pending.resolve(msg.data ?? { events: [] });
          }
          return;
        }
        if (msg.type === "thread_cleared") {
          const pending = this.threadClearRequests.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.threadClearRequests.delete(msg.request_id);
            if (msg.error) pending.reject(new Error(msg.error));
            else pending.resolve(msg.deleted);
          }
          return;
        }
        if (msg.type === "task_branches") {
          this.branchRequests.get(msg.request_id)?.(msg.branches, msg.error);
          return;
        }
        if (msg.type === "connector_list_result") {
          const pending = this.connectorListRequests.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.connectorListRequests.delete(msg.request_id);
            if (msg.error) pending.reject(new Error(msg.error));
            else pending.resolve({ connectors: msg.connectors, grants: msg.grants, audit: msg.audit });
          }
          return;
        }
        if (msg.type === "slack_connect_result") {
          const pending = this.slackConnectRequests.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.slackConnectRequests.delete(msg.request_id);
            if (msg.success && msg.connector) pending.resolve(msg.connector);
            else pending.reject(new Error(msg.error || "Slack connection failed."));
          }
          return;
        }
        if (msg.type === "connector_grant_result") {
          const pending = this.connectorGrantRequests.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.connectorGrantRequests.delete(msg.request_id);
            if (msg.success && msg.grant) pending.resolve(msg.grant);
            else pending.reject(new Error(msg.error || "Connector grant failed."));
          }
          return;
        }
        if (msg.type === "slack_post_result") {
          const pending = this.slackPostRequests.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.slackPostRequests.delete(msg.request_id);
            if (msg.success) pending.resolve(msg);
            else pending.reject(new Error(msg.error || "Slack post failed."));
          }
          return;
        }
        if (msg.type === "coordinator_input_result") {
          const pending = this.pendingCoordinatorInputs.get(msg.request_id);
          if (pending?.agentId === msg.agent_id) pending.finish(parseCoordinatorInputResult(msg));
          return;
        }
        if (msg.type === "snapshot") {
          this.botAccess = msg.bot_access === true;
          this.supportsVaultAssetAck = msg.features?.includes("vault_asset_ack") ?? false;
          this.supportsVaultWriteAck = msg.features?.includes("vault_write_ack") ?? false;
          this.supportsVaultMutationAck = msg.features?.includes("vault_mutation_ack") ?? false;
          this.supportsVaultListResult = msg.features?.includes("vault_list_result") ?? false;
          this.supportsVaultWriteConflictCheck = msg.features?.includes("vault_write_conflict_check") ?? false;
          this.supportsVaultWriteDigest = msg.features?.includes("vault_write_digest") ?? false;
          this.supportsVaultWriteHttp = msg.features?.includes("vault_write_http") ?? false;
          this.supportsVaultReadHttp = msg.features?.includes("vault_read_http") ?? false;
          this.supportsVaultPeekDigest = msg.features?.includes("vault_peek_digest") ?? false;
          this.supportsVaultCreateExclusive = msg.features?.includes("vault_create_exclusive") ?? false;
          this.supportsMemoryWriteAck = msg.features?.includes("memory_write_ack") ?? false;
          this.supportsMemoryCards = msg.features?.includes("memory_cards") ?? false;
          this.supportsObsidianBridge = msg.features?.includes("obsidian_bridge") ?? false;
          this.supportsGitShip = msg.features?.includes("git_ship") ?? false;
          this.supportsGitShipPaths = msg.features?.includes("git_ship_paths") ?? false;
          this.supportsForkOutput = msg.features?.includes("fork_output") ?? false;
          this.supportsConversationFork = msg.features?.includes("conversation_fork") ?? false;
          this.supportsConversationForkBeforeSeq = msg.features?.includes("conversation_fork_before_seq") ?? false;
          this.supportsConversationForkCheckpointEvent = msg.features?.includes("conversation_fork_checkpoint_event") ?? false;
          this.supportsPlanTaskLaunch = msg.features?.includes("plan_task_launch") ?? false;
          this.supportsAgentThreads = msg.features?.includes("agent_threads") ?? false;
          this.supportsAgentThreadLive = msg.features?.includes("agent_thread_live") ?? false;
          this.supportsSlackConnectors = msg.features?.includes("connectors_slack_post") ?? false;
          this.supportsSlackGrantDelete = msg.features?.includes("connectors_slack_grant_delete") ?? false;
          this.supportsBotAtomicLaunch = msg.features?.includes("bot_atomic_launch") ?? false;
          this.supportsAllBoardBotRuns = msg.features?.includes("bot_runs_all_boards") ?? false;
          this.supportsWebPreviewCapture = msg.features?.includes("web_preview_capture") ?? false;
        }
        if (msg.type === "vault_peeked" && msg.sha256) {
          this.rememberVaultContentDigest(msg.dir ?? "", msg.path, msg.sha256);
        }
        if (msg.type === "vault_write_result") {
          const pending = this.pendingVaultWrites.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingVaultWrites.delete(msg.request_id);
            if (msg.success) pending.resolve();
            else pending.reject(new Error(msg.error || "Vault note could not be saved."));
          }
        }
        if (msg.type === "vault_mutation_result") {
          const pending = this.pendingVaultMutations.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingVaultMutations.delete(msg.request_id);
            if (msg.success) pending.resolve();
            else pending.reject(new Error(msg.error || `Vault ${msg.operation} failed.`));
          }
        }
        if (msg.type === "vault_asset_saved" && msg.request_id) {
          const pending = this.pendingVaultAssets.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingVaultAssets.delete(msg.request_id);
            pending.resolve({ path: msg.path, confirmed: true });
          }
        } else if (msg.type === "vault_asset_failed" && msg.request_id) {
          const pending = this.pendingVaultAssets.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingVaultAssets.delete(msg.request_id);
            pending.reject(new Error(msg.message));
          }
        }
        if (msg.type === "memory_write_result") {
          const pending = this.pendingMemoryWrites.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingMemoryWrites.delete(msg.request_id);
            if (msg.success) pending.resolve();
            else pending.reject(new Error(msg.error || "Memory could not be saved."));
          }
        } else if (msg.type === "memory_cards_write_result") {
          const pending = this.pendingMemoryCardWrites.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingMemoryCardWrites.delete(msg.request_id);
            if (msg.success) pending.resolve();
            else pending.reject(new Error(msg.error || "Memory cards could not be saved."));
          }
        } else if (msg.type === "git_ship_result" && msg.request_id) {
          const pending = this.pendingGitShips.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingGitShips.delete(msg.request_id);
            pending.resolve(msg);
          }
        } else if (msg.type === "fork_output_result" && msg.request_id) {
          const pending = this.pendingForkOutputs.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingForkOutputs.delete(msg.request_id);
            pending.resolve(msg);
          }
        } else if (msg.type === "fork_conversation_result" && msg.request_id) {
          const pending = this.pendingForkConversations.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingForkConversations.delete(msg.request_id);
            pending.resolve(msg);
          }
        } else if (msg.type === "web_preview_capture_result" && msg.request_id) {
          const pending = this.pendingWebPreviewCaptures.get(msg.request_id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingWebPreviewCaptures.delete(msg.request_id);
            if (msg.success) pending.resolve(msg);
            else pending.reject(new Error(msg.error || "Controlled browser capture failed."));
          }
        } else if (msg.type === "memory" && !this.supportsMemoryWriteAck) {
          for (const [requestId, pending] of this.pendingMemoryWrites) {
            if (pending.nodeId === msg.node_id && pending.text === msg.text) {
              clearTimeout(pending.timeout);
              this.pendingMemoryWrites.delete(requestId);
              pending.resolve();
            }
          }
        }
        this.handlers.onControl(msg);
      } else {
        const buf = new Uint8Array(ev.data as ArrayBuffer);
        const len = buf[0];
        const id = new TextDecoder().decode(buf.subarray(1, 1 + len));
        this.handlers.onPty(id, buf.subarray(1 + len));
      }
    };
    this.ws.onopen = () => {
      this.offlineTerminalNoticeShown = false;
      this.offlineControlNoticeShown = false;
      this.ws.send(JSON.stringify({ cmd: "authenticate", token }));
      for (const [agentId, size] of this.pendingPtyResizes) {
        this.ws.send(JSON.stringify({ cmd: "pty_resize", agent_id: agentId, ...size }));
      }
      this.pendingPtyResizes.clear();
    };
    this.ws.onclose = () => {
      for (const pending of this.pendingCoordinatorInputs.values()) {
        pending.finish({ status: "unconfirmed", message: "The connection closed before the terminal confirmed delivery." });
      }
      for (const [id, pending] of this.pendingVaultWrites) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before the vault write was confirmed."));
        this.pendingVaultWrites.delete(id);
      }
      for (const [id, pending] of this.pendingVaultMutations) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before confirmation; refresh the vault before retrying because the change may have completed."));
        this.pendingVaultMutations.delete(id);
      }
      for (const [id, pending] of this.pendingVaultAssets) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before the attachment was confirmed."));
        this.pendingVaultAssets.delete(id);
      }
      for (const [id, pending] of this.pendingMemoryWrites) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before project memory was confirmed."));
        this.pendingMemoryWrites.delete(id);
      }
      for (const [id, pending] of this.pendingMemoryCardWrites) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before memory cards were confirmed."));
        this.pendingMemoryCardWrites.delete(id);
      }
      for (const [id, pending] of this.pendingGitShips) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before git ship finished; check the worktree before retrying."));
        this.pendingGitShips.delete(id);
      }
      for (const [id, pending] of this.pendingForkOutputs) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before fork output finished; check the worktree before retrying."));
        this.pendingForkOutputs.delete(id);
      }
      for (const [id, pending] of this.pendingForkConversations) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before conversation fork finished; check the worktree before retrying."));
        this.pendingForkConversations.delete(id);
      }
      for (const [id, pending] of this.pendingWebPreviewCaptures) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before the controlled browser capture finished; check Artifacts before retrying."));
        this.pendingWebPreviewCaptures.delete(id);
      }
      for (const [id, pending] of this.connectorListRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before connector state loaded."));
        this.connectorListRequests.delete(id);
      }
      for (const [id, pending] of this.slackConnectRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before Slack connected; check Integrations before retrying."));
        this.slackConnectRequests.delete(id);
      }
      for (const [id, pending] of this.connectorGrantRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before the connector grant changed."));
        this.connectorGrantRequests.delete(id);
      }
      for (const [id, pending] of this.slackPostRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before Slack confirmed the post; check the channel before retrying."));
        this.slackPostRequests.delete(id);
      }
      for (const [id, pending] of this.threadRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before the conversation thread loaded."));
        this.threadRequests.delete(id);
      }
      for (const [id, pending] of this.threadClearRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection closed before the conversation thread was cleared."));
        this.threadClearRequests.delete(id);
      }
      for (const finish of Array.from(this.planTaskRequests.values())) {
        finish(null, "Connection closed before the plan task action was confirmed.");
      }
      this.handlers.onClose?.();
    };
  }

  private reportTerminalOffline() {
    if (this.offlineTerminalNoticeShown) return;
    this.offlineTerminalNoticeShown = true;
    this.handlers.onError?.("Terminal connection is offline. Typed input was not sent; the latest resize will apply after reconnection.");
  }

  private reportControlOffline() {
    if (this.offlineControlNoticeShown) return;
    this.offlineControlNoticeShown = true;
    this.handlers.onError?.("Control connection is offline. The action was not sent; try again after reconnection.");
  }

  private send(msg: object, reportOffline = true): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) {
      if (reportOffline) this.reportControlOffline();
      return false;
    }
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      if (reportOffline) this.reportControlOffline();
      return false;
    }
  }

  private sendBinary(agentId: string, bytes: Uint8Array): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.reportTerminalOffline();
      return false;
    }
    const id = new TextEncoder().encode(agentId);
    const frame = new Uint8Array(1 + id.length + bytes.length);
    frame[0] = id.length;
    frame.set(id, 1);
    frame.set(bytes, 1 + id.length);
    this.ws.send(frame);
    return true;
  }

  whenOpen(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((res) => this.ws.addEventListener("open", () => res(), { once: true }));
  }

  /** True once the socket is fully closed — a dead client must not block
   * connect(), or the board would be stuck offline beyond the startup burst. */
  isClosed(): boolean {
    return this.ws.readyState === WebSocket.CLOSED;
  }

  close() {
    this.ws.close();
  }

  setAgentChain(workspaceId: string, chain: string[]) {
    this.send({ cmd: "set_agent_chain", workspace_id: workspaceId, chain });
  }

  get conversationForkBeforeSeqSupported(): boolean {
    return this.supportsConversationForkBeforeSeq;
  }

  private botRequests = new Map<string, (data: BotData | null, error: string | null) => void>();
  get allBoardBotRunsSupported(): boolean {
    return this.supportsAllBoardBotRuns;
  }

  bots(board: string, action: BotAction): Promise<BotData> {
    if (!this.botAccess) return Promise.reject(new Error("Bot profiles require an operator connection."));
    const request_id = uuidV4();
    return new Promise((resolve, reject) => {
      const finish = (data: BotData | null, error: string | null) => {
        clearTimeout(timer);
        this.botRequests.delete(request_id);
        if (data) resolve(data);
        else reject(new Error(error || "Bots unavailable"));
      };
      const timer = window.setTimeout(() => finish(null, "Request unconfirmed. Refresh to check."), 8000);
      this.botRequests.set(request_id, finish);
      if (!this.send({ cmd: "bots", board, action, request_id }, false)) finish(null, "Offline");
    });
  }

  private planTaskRequests = new Map<string, (data: PlanTaskData | null, error: string | null) => void>();
  planTasks(action: PlanTaskAction): Promise<PlanTaskData> {
    const request_id = uuidV4();
    return new Promise((resolve, reject) => {
      const finish = (data: PlanTaskData | null, error: string | null) => {
        clearTimeout(timer);
        this.planTaskRequests.delete(request_id);
        if (data) resolve(data);
        else reject(new Error(error || "Plan tasks unavailable"));
      };
      const timer = window.setTimeout(() => finish(null, "Request unconfirmed. Refresh to check."), 8000);
      this.planTaskRequests.set(request_id, finish);
      if (!this.send({ cmd: "plan_tasks", action, request_id }, false)) finish(null, "Offline");
    });
  }

  private threadRequests = new Map<string, { resolve: (data: ThreadEventsData) => void; reject: (error: Error) => void; timeout: number }>();
  private threadClearRequests = new Map<string, { resolve: (deleted: number) => void; reject: (error: Error) => void; timeout: number }>();
  private supportsAgentThreads = false;
  private supportsAgentThreadLive = false;

  get agentThreadsSupported(): boolean {
    return this.supportsAgentThreads;
  }

  get agentThreadLiveSupported(): boolean {
    return this.supportsAgentThreadLive;
  }

  threadEvents(agentId: string, afterSeq = 0, limit = 200, threadId?: string, tail = false): Promise<ThreadEventsData> {
    if (!this.supportsAgentThreads) return Promise.reject(new Error("This Canvas daemon does not support durable conversation threads yet."));
    const requestId = uuidV4();
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.threadRequests.delete(requestId);
        reject(new Error("Timed out loading the durable conversation thread."));
      }, 10_000);
      this.threadRequests.set(requestId, { resolve, reject, timeout });
      if (!this.send({ cmd: "thread_events_read", request_id: requestId, agent_id: agentId, after_seq: afterSeq, limit, thread_id: threadId, ...(tail ? { tail: true } : {}) }, false)) {
        window.clearTimeout(timeout);
        this.threadRequests.delete(requestId);
        reject(new Error("Control connection is offline."));
      }
    });
  }

  threadClear(agentId: string): Promise<number> {
    if (!this.supportsAgentThreads) return Promise.reject(new Error("This Canvas daemon does not support durable conversation threads yet."));
    const requestId = uuidV4();
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.threadClearRequests.delete(requestId);
        reject(new Error("Timed out clearing the durable conversation thread."));
      }, 10_000);
      this.threadClearRequests.set(requestId, { resolve, reject, timeout });
      if (!this.send({ cmd: "thread_clear", request_id: requestId, agent_id: agentId }, false)) {
        window.clearTimeout(timeout);
        this.threadClearRequests.delete(requestId);
        reject(new Error("Control connection is offline."));
      }
    });
  }

  private supportsSlackConnectors = false;
  private supportsSlackGrantDelete = false;

  get slackConnectorsSupported(): boolean {
    return this.supportsSlackConnectors;
  }

  get slackGrantDeleteSupported(): boolean {
    return this.supportsSlackGrantDelete;
  }

  private connectorListRequests = new Map<string, { resolve: (inventory: ConnectorInventory) => void; reject: (error: Error) => void; timeout: number }>();
  private slackConnectRequests = new Map<string, { resolve: (connector: ConnectorRecord) => void; reject: (error: Error) => void; timeout: number }>();
  private connectorGrantRequests = new Map<string, { resolve: (grant: ConnectorGrant) => void; reject: (error: Error) => void; timeout: number }>();
  private slackPostRequests = new Map<string, { resolve: (result: SlackPostResult) => void; reject: (error: Error) => void; timeout: number }>();

  private connectorRequest<T>(
    requests: Map<string, { resolve: (value: T) => void; reject: (error: Error) => void; timeout: number }>,
    msg: Record<string, unknown>,
    timeoutMessage: string,
  ): Promise<T> {
    const requestId = uuidV4();
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        requests.delete(requestId);
        reject(new Error(timeoutMessage));
      }, 15_000);
      requests.set(requestId, { resolve, reject, timeout });
      if (!this.send({ ...msg, request_id: requestId }, false)) {
        window.clearTimeout(timeout);
        requests.delete(requestId);
        reject(new Error("Control connection is offline."));
      }
    });
  }

  connectors(boardId: string): Promise<ConnectorInventory> {
    return this.connectorRequest(
      this.connectorListRequests,
      { cmd: "connector_list", board_id: boardId },
      "Connector state timed out.",
    );
  }

  private controlTransportIsLoopback(): boolean {
    try {
      const hostname = new URL(`http://${this.daemonHost}`).hostname.toLowerCase();
      if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]") return true;
      const ipv4 = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      return ipv4 !== null && Number(ipv4[1]) === 127 && ipv4.slice(1).every((part) => Number(part) <= 255);
    } catch {
      return false;
    }
  }

  slackConnect(label: string, token: string, boardId: string): Promise<ConnectorRecord> {
    if (!this.controlTransportIsLoopback()) {
      return Promise.reject(new Error("Slack credentials cannot be sent over a plaintext remote connection; use an SSH tunnel or open Settings on the daemon host."));
    }
    return this.connectorRequest(
      this.slackConnectRequests,
      { cmd: "slack_connect", label, token, board_id: boardId },
      "Slack validation timed out.",
    );
  }

  slackDisconnect(connectorId: string, boardId: string): Promise<ConnectorRecord> {
    return this.connectorRequest(
      this.slackConnectRequests,
      { cmd: "slack_disconnect", connector_id: connectorId, board_id: boardId },
      "Slack disconnect timed out.",
    );
  }

  slackGrantCreate(input: {
    connectorId: string;
    channel: string;
    holderKind: string;
    holderId: string;
    boardId: string;
  }): Promise<ConnectorGrant> {
    return this.connectorRequest(
      this.connectorGrantRequests,
      {
        cmd: "slack_grant_create",
        connector_id: input.connectorId,
        channel: input.channel,
        holder_kind: input.holderKind,
        holder_id: input.holderId,
        board_id: input.boardId,
        mode: "allow_always",
      },
      "Slack grant creation timed out.",
    );
  }

  slackGrantSetEnabled(grantId: string, enabled: boolean): Promise<ConnectorGrant> {
    return this.connectorRequest(
      this.connectorGrantRequests,
      { cmd: "slack_grant_set_enabled", grant_id: grantId, enabled },
      "Slack grant update timed out.",
    );
  }

  slackGrantDelete(grantId: string): Promise<ConnectorGrant> {
    return this.connectorRequest(
      this.connectorGrantRequests,
      { cmd: "slack_grant_delete", grant_id: grantId },
      "Slack grant delete timed out.",
    );
  }

  slackPost(channel: string, text: string, connectorId?: string): Promise<SlackPostResult> {
    return this.connectorRequest(
      this.slackPostRequests,
      { cmd: "slack_post", channel, text, connector_id: connectorId ?? null },
      "Slack post confirmation timed out.",
    );
  }

  private branchRequests = new Map<string, (branches: string[], error?: string) => void>();
  taskBranches(workspaceId?: string): Promise<string[]> {
    const id = uuidV4();
    return new Promise((resolve, reject) => {
      const finish = (branches: string[], error?: string) => {
        clearTimeout(timer);
        this.branchRequests.delete(id);
        if (error) reject(new Error(error));
        else resolve(branches);
      };
      const timer = window.setTimeout(() => finish([], "Branch listing timed out"), 6000);
      this.branchRequests.set(id, finish);
      if (!this.send({ cmd: "task_branches", request_id: id, workspace_id: workspaceId ?? null }, false))
        finish([], "Offline");
    });
  }

  spawnAgent(name: string, command: string, cwd = ".", workspaceId?: string, permission?: string, boardId?: string, accountId?: string, initialInput?: string, baseRef?: string, botTaskId?: string, planTaskId?: number, botLaunch?: { bot: Bot; ticket?: string }): boolean {
    if (planTaskId != null && !this.supportsPlanTaskLaunch) return false;
    if (botLaunch && !this.supportsBotAtomicLaunch) return false;
    return this.send({ cmd: "spawn_agent", base_ref: baseRef, name, command, cwd, workspace_id: workspaceId ?? null, permission: permission ?? null, board_id: boardId ?? null, account_id: accountId ?? null, initial_input: initialInput ?? null, bot_task_id: botTaskId ?? null, bot: botLaunch?.bot ?? null, bot_ticket: botLaunch?.ticket ?? null, plan_task_id: planTaskId ?? null });
  }

  resumeAgent(agentId: string) {
    this.send({ cmd: "resume_agent", agent_id: agentId });
  }
  freshAgentSession(agentId: string) {
    this.send({ cmd: "fresh_agent_session", agent_id: agentId });
  }

  studioDoc(boardId?: string) {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    this.send({ cmd: "studio_doc", board_id: boardId ?? "main" });
    return true;
  }

  vaultList(dir: string, requestId: string): boolean {
    return this.send({ cmd: "vault_list", dir, request_id: requestId });
  }

  repoTree(dir: string) {
    this.send({ cmd: "repo_tree", dir });
  }

  repoRead(dir: string, path: string) {
    this.send({ cmd: "repo_read", dir, path });
  }

  repoWrite(dir: string, path: string, text: string, baseText: string) {
    this.send({ cmd: "repo_write", dir, path, text, base_text: baseText });
  }

  vaultRead(dir: string, path: string, requestId?: string): boolean {
    if (requestId && this.supportsVaultReadHttp) {
      void this.vaultReadHttp(dir, path, requestId);
      return true;
    }
    return this.send({ cmd: "vault_read", dir, path, request_id: requestId });
  }

  private vaultContentDigestKey(dir: string, path: string): string {
    return JSON.stringify([dir, path]);
  }

  private rememberVaultContentDigest(dir: string, path: string, sha256: string) {
    this.vaultContentDigests.set(this.vaultContentDigestKey(dir, path), sha256);
  }

  private vaultHttpUrl(route: string, dir: string, path: string, extra?: Record<string, string>): string {
    const query = new URLSearchParams({ dir, path, ...extra });
    const base = this.daemonHttpBase();
    return `${base}/api/${route}?${query}`;
  }

  private async vaultReadHttp(dir: string, path: string, requestId: string): Promise<void> {
    const legacyFallback = () => this.send({ cmd: "vault_read", dir, path, request_id: requestId });
    try {
      const response = await fetch(this.vaultHttpUrl("vault-read", dir, path), {
        headers: { Authorization: `Bearer ${this.token}` },
        cache: "no-store",
      });
      if (response.status === 404) {
        const message = (await response.text()).trim();
        if (!message) {
          legacyFallback();
          return;
        }
        throw new Error(message);
      }
      if (!response.ok) throw new Error((await response.text()).trim() || `vault read failed (${response.status})`);
      const text = await response.text();
      this.handlers.onControl({
        type: "vault_read_result",
        request_id: requestId,
        dir,
        path,
        text,
        error: null,
      });
    } catch (error) {
      this.handlers.onControl({
        type: "vault_read_result",
        request_id: requestId,
        dir,
        path,
        text: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  vaultPeek(dir: string, path: string) {
    if (!this.supportsVaultReadHttp) {
      const baseSha256 = this.supportsVaultPeekDigest ? this.vaultContentDigests.get(this.vaultContentDigestKey(dir, path)) : undefined;
      this.send({ cmd: "vault_peek", dir, path, base_sha256: baseSha256 ?? null });
      return;
    }
    const key = this.vaultContentDigestKey(dir, path);
    const now = performance.now();
    const startedAt = this.vaultPeeksInFlight.get(key);
    // Adding a pin and mounting its node can fire the same initial peek a few
    // milliseconds apart. Hold duplicates while a request is young, but never
    // beyond the startup burst: the next regular poll can still recover if the first request stalls.
    if (startedAt !== undefined && now - startedAt < 1_200) return;
    this.vaultPeeksInFlight.set(key, now);
    const finish = () => {
      if (this.vaultPeeksInFlight.get(key) === now) this.vaultPeeksInFlight.delete(key);
    };
    const knownSha256 = this.vaultContentDigests.get(key);
    const baseSha256 = this.supportsVaultPeekDigest ? knownSha256 : undefined;
    const extra = baseSha256 ? { base_sha256: baseSha256 } : undefined;
    const legacyFallback = () => this.send({ cmd: "vault_peek", dir, path, base_sha256: baseSha256 ?? null });
    void fetch(this.vaultHttpUrl("vault-read", dir, path, extra), {
      headers: { Authorization: `Bearer ${this.token}` },
      cache: "no-store",
    }).then(async (response) => {
      if (response.status === 204) return;
      if (response.status === 404) {
        const message = (await response.text()).trim();
        if (!message) {
          legacyFallback();
          return;
        }
        throw new Error(message);
      }
      if (!response.ok) throw new Error((await response.text()).trim() || `vault read failed (${response.status})`);
      const text = await response.text();
      const sha256 = response.headers.get("x-canvas-vault-sha256") ?? await sha256Hex(text);
      this.rememberVaultContentDigest(dir, path, sha256);
      this.handlers.onControl({ type: "vault_peeked", dir, path, text, sha256 });
    }).catch((error) => {
      this.handlers.onError?.(`Vault note could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(finish);
  }

  vaultAsset(dir: string, path: string) {
    const url = this.vaultHttpUrl("vault-asset", dir, path);
    const legacyFallback = () => this.send({ cmd: "vault_asset", dir, path });
    void fetch(url, { headers: { Authorization: `Bearer ${this.token}` } })
      .then(async (response) => {
        if (response.status === 404) {
          const message = (await response.text()).trim();
          // Daemons before the streaming endpoint answer with an empty route
          // 404. The authenticated endpoint itself returns a vault-specific
          // body for missing files, so only the former falls back to WS.
          if (!message) {
            legacyFallback();
            return;
          }
          throw new Error(message);
        }
        if (!response.ok) throw new Error((await response.text()).trim() || `vault asset failed (${response.status})`);
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        this.handlers.onControl({
          type: "vault_asset_data",
          dir,
          path,
          mime: blob.type || "application/octet-stream",
          data: objectUrl,
          encoding: "url",
        });
      })
      .catch((error) => {
        this.handlers.onError?.(`Vault attachment could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  private daemonHttpBase(): string {
    const scheme = location.protocol === "https:" ? "https" : "http";
    return `${scheme}://${this.daemonHost}`;
  }

  private apiUrl(path: string): string {
    return `${this.daemonHttpBase()}/api/${path}`;
  }

  private async apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(this.apiUrl(path), {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, ...(init?.headers ?? {}) },
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error((await response.text()).trim() || `daemon request failed (${response.status})`);
    }
    return response.json() as Promise<T>;
  }

  mobileNetwork(): Promise<MobileNetworkInfo> {
    return this.apiFetch<MobileNetworkInfo>("network");
  }

  mobileTokens(): Promise<MobileTokenRecord[]> {
    return this.apiFetch<{ tokens: MobileTokenRecord[] }>("tokens").then((data) => data.tokens);
  }

  mobileTokenMint(scope: "operator" | "observer", ttlSecs: number): Promise<MobileTokenRecord> {
    return this.apiFetch<MobileTokenRecord>("tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, ttl_secs: ttlSecs }),
    });
  }

  async mobileTokenRevoke(token: string): Promise<void> {
    await this.apiFetch<{ revoked: boolean }>("tokens/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
  }

  async artifactAsset(artifactId: string): Promise<string> {
    const query = new URLSearchParams({ id: artifactId });
    const base = this.daemonHttpBase();
    const response = await fetch(`${base}/api/artifact-asset?${query}`, {
      headers: { Authorization: `Bearer ${this.token}` },
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error((await response.text()).trim() || `artifact evidence failed (${response.status})`);
    }
    return URL.createObjectURL(await response.blob());
  }

  vaultAppend(dir: string, path: string, text: string): boolean {
    return this.send({ cmd: "vault_append", dir, path, text });
  }

  async vaultWrite(dir: string, path: string, text: string, baseText?: string, createOnly = false, recreateMissing = false): Promise<boolean> {
    if (baseText !== undefined && !this.supportsVaultWriteConflictCheck) {
      throw new Error("This daemon cannot protect notes from external edits; restart it before saving.");
    }
    const exclusive = createOnly || (recreateMissing && baseText === undefined);
    if (exclusive && !this.supportsVaultCreateExclusive) {
      throw new Error("This daemon cannot safely create notes without replacing an existing file; restart it before creating.");
    }
    let base: { base_text?: string; base_sha256?: string } = baseText === undefined ? {} : { base_text: baseText };
    if (baseText !== undefined && this.supportsVaultWriteDigest) {
      const digest = await sha256Hex(baseText);
      // The digest keeps large-note saves under the control-frame budget by
      // avoiding a second copy of the note. A pure-JS fallback keeps this
      // available on plain-http LAN pages where WebCrypto is unavailable.
      base = { base_sha256: digest };
    }
    const creation = exclusive ? { create_only: true } : recreateMissing ? { recreate_missing: true } : {};
    const textBytes = new TextEncoder().encode(text);
    if (textBytes.byteLength > VAULT_WRITE_WS_SAFE_TEXT_BYTES) {
      const digest = base.base_sha256;
      if (textBytes.byteLength > VAULT_WRITE_HTTP_MAX_BYTES) {
        throw new Error("Vault notes over 64 MiB cannot be saved from the board yet.");
      }
      if (this.supportsVaultWriteHttp && (baseText === undefined || digest)) {
        return this.vaultWriteHttp(dir, path, textBytes, digest, exclusive, recreateMissing);
      }
      throw new Error("This daemon cannot safely save notes over 1 MiB; restart it before saving.");
    }
    if (!this.supportsVaultWriteAck) {
      // Older daemons can accept the write, but cannot prove that it reached disk.
      if (!this.send({ cmd: "vault_write", dir, path, text, ...base, ...creation }, false)) {
        return Promise.reject(new Error("Vault connection is offline; note was not sent."));
      }
      return Promise.resolve(false);
    }
    const requestId = globalThis.crypto?.randomUUID?.() ?? `vault-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingVaultWrites.delete(requestId);
        reject(new Error("Timed out waiting for the vault to confirm this note."));
      }, 15_000);
      this.pendingVaultWrites.set(requestId, {
        resolve: () => resolve(true),
        reject,
        timeout,
      });
      if (!this.send({ cmd: "vault_write", dir, path, text, ...base, ...creation, request_id: requestId }, false)) {
        clearTimeout(timeout);
        this.pendingVaultWrites.delete(requestId);
        reject(new Error("Vault connection is offline; note was not sent."));
      }
    });
  }

  private async vaultWriteHttp(
    dir: string,
    path: string,
    textBytes: Uint8Array,
    baseSha256: string | undefined,
    createOnly: boolean,
    recreateMissing: boolean,
  ): Promise<boolean> {
    const params = new URLSearchParams({ dir, path });
    if (baseSha256) params.set("base_sha256", baseSha256);
    if (createOnly) params.set("create_only", "true");
    if (recreateMissing) params.set("recreate_missing", "true");
    let response: Response;
    try {
      response = await fetch(`${this.daemonHttpBase()}/api/vault-write?${params.toString()}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: textBytes,
        cache: "no-store",
      });
    } catch (error) {
      throw new Error(`Vault connection is offline; note was not sent. ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim();
      if (response.status === 404 || response.status === 405) {
        throw new Error("This daemon cannot save large vault notes over HTTP; restart it before saving.");
      }
      throw new Error(detail || `Vault note could not be saved (HTTP ${response.status}).`);
    }
    return true;
  }

  private async waitForVaultAssetBudget(frameBytes: number) {
    const burst = 7.5 * 1024 * 1024; // keep headroom under canvasd's 8 MiB control burst
    const refillPerMs = (2 * 1024 * 1024) / 1000;
    if (frameBytes > burst) throw new Error("Attachment frame exceeds the browser upload limit.");
    while (true) {
      const now = performance.now();
      this.vaultAssetTokens = Math.min(burst, this.vaultAssetTokens + (now - this.vaultAssetTokenAt) * refillPerMs);
      this.vaultAssetTokenAt = now;
      if (this.vaultAssetTokens >= frameBytes) {
        this.vaultAssetTokens -= frameBytes;
        return;
      }
      await new Promise((resolve) => window.setTimeout(resolve, Math.ceil((frameBytes - this.vaultAssetTokens) / refillPerMs)));
    }
  }

  async vaultWriteAsset(dir: string, path: string, data: string): Promise<VaultAssetWriteResult> {
    // A legacy daemon ignores request_id and never replies with a correlated
    // acknowledgement. Send the compatible frame shape and report it as
    // unconfirmed instead of timing out (which can provoke duplicate drops).
    if (!this.supportsVaultAssetAck) {
      const frame = JSON.stringify({ cmd: "vault_write_asset", dir, path, data });
      await this.waitForVaultAssetBudget(new TextEncoder().encode(frame).byteLength);
      if (this.ws.readyState !== WebSocket.OPEN) throw new Error("Connection closed before the attachment could be sent.");
      return new Promise<VaultAssetWriteResult>((resolve, reject) => {
        const onMessage = (ev: MessageEvent) => {
          if (typeof ev.data !== "string") return;
          let msg: ServerMsg;
          try { msg = JSON.parse(ev.data) as ServerMsg; } catch { return; }
          if (msg.type === "error" && msg.message.startsWith("vault write-asset failed:")) {
            cleanup();
            reject(new Error(msg.message));
            return;
          }
          if (msg.type === "vault_asset_saved" && !msg.request_id) {
            cleanup();
            resolve({ path: msg.path, confirmed: true });
          }
        };
        const cleanup = () => {
          clearTimeout(timeout);
          if (typeof this.ws.removeEventListener === "function") {
            this.ws.removeEventListener("message", onMessage);
          } else if (this.ws.onmessage === onMessage) {
            this.ws.onmessage = null;
          }
        };
        const timeout = window.setTimeout(() => {
          cleanup();
          resolve({ path, confirmed: false });
        }, 1_500);
        if (typeof this.ws.addEventListener === "function" && typeof this.ws.removeEventListener === "function") {
          this.ws.addEventListener("message", onMessage);
        } else {
          const previous = this.ws.onmessage;
          this.ws.onmessage = (event) => {
            previous?.call(this.ws, event);
            onMessage(event);
          };
        }
        try { this.ws.send(frame); }
        catch (error) {
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
    const requestId = globalThis.crypto?.randomUUID?.() ?? `asset-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const frame = JSON.stringify({ cmd: "vault_write_asset", dir, path, data, request_id: requestId });
    await this.waitForVaultAssetBudget(new TextEncoder().encode(frame).byteLength);
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error("Connection closed before the attachment could be sent.");
    return new Promise<VaultAssetWriteResult>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingVaultAssets.delete(requestId);
        reject(new Error("Timed out waiting for the vault to confirm this attachment."));
      }, 60_000);
      this.pendingVaultAssets.set(requestId, { resolve, reject, timeout });
      try {
        this.ws.send(frame);
      } catch (error) {
        clearTimeout(timeout);
        this.pendingVaultAssets.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private vaultMutation(operation: "delete" | "rename", dir: string, path: string, newPath?: string): Promise<void> {
    if (!this.supportsVaultMutationAck) {
      return Promise.reject(new Error("This daemon cannot confirm vault rename/delete operations; restart it before continuing."));
    }
    const requestId = globalThis.crypto?.randomUUID?.() ?? `vault-mutation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingVaultMutations.delete(requestId);
        reject(new Error(`Timed out waiting for the vault to confirm this ${operation}.`));
      }, 15_000);
      this.pendingVaultMutations.set(requestId, { resolve, reject, timeout });
      const sent = operation === "delete"
        ? this.send({ cmd: "vault_delete", dir, path, request_id: requestId }, false)
        : this.send({ cmd: "vault_rename", dir, path, new_path: newPath, request_id: requestId }, false);
      if (!sent) {
        clearTimeout(timeout);
        this.pendingVaultMutations.delete(requestId);
        reject(new Error("Vault connection is offline; operation was not sent."));
      }
    });
  }

  vaultDelete(dir: string, path: string): Promise<void> {
    return this.vaultMutation("delete", dir, path);
  }
  vaultRename(dir: string, path: string, newPath: string): Promise<void> {
    return this.vaultMutation("rename", dir, path, newPath);
  }
  vaultGraph(dir: string) {
    this.send({ cmd: "vault_graph", dir });
  }
  vaultDiscover() {
    this.send({ cmd: "vault_discover" });
  }
  vaultRegister(dir: string) {
    this.send({ cmd: "vault_register", dir });
  }
  obsidianBridgeInstall(dir: string): boolean {
    return this.supportsObsidianBridge && this.send({ cmd: "obsidian_bridge_install", dir });
  }
  obsidianBridgeStatus(dir: string): boolean {
    return this.supportsObsidianBridge && this.send({ cmd: "obsidian_bridge_status", dir }, false);
  }
  obsidianBridgeCommand(dir: string, id: string, commandType: "open_note" | "create_or_open_note" | "sync_now", path?: string, create = false): boolean {
    return this.supportsObsidianBridge && this.send({ cmd: "obsidian_bridge_command", dir, id, command_type: commandType, path: path ?? null, create });
  }
  openObsidian(vaultDir: string, path: string) {
    window.open(obsidianOpenUri(vaultDir, path), "_blank", "noopener");
  }
  defaultVaultDir(): Promise<string | null> {
    return Promise.resolve(null);
  }

  vaultSearch(dir: string, query: string) {
    this.send({ cmd: "vault_search", dir, query });
  }

  gitPush(agentId: string) {
    this.send({ cmd: "git_push", agent_id: agentId });
  }


  supportsSelectiveGitShip(): boolean {
    return this.supportsGitShipPaths;
  }

  gitShip(agentId: string, target: GitShipTarget, message?: string, paths?: string[] | null): Promise<GitShipResult> {
    if (!this.supportsGitShip) return Promise.reject(new Error("This Canvas daemon does not support git ship yet; restart it before shipping."));
    if (paths != null && !this.supportsGitShipPaths) return Promise.reject(new Error("This Canvas daemon does not support selective git ship yet; restart it before shipping selected files."));
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Canvas is offline; git ship was not sent."));
    const requestId = globalThis.crypto?.randomUUID?.() ?? `git-ship-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingGitShips.delete(requestId);
        reject(new Error("Timed out waiting for git ship; check the worktree before retrying."));
      }, 30_000);
      this.pendingGitShips.set(requestId, { resolve, reject, timeout });
      if (!this.send({ cmd: "git_ship", agent_id: agentId, target, message: message?.trim() || null, ...(paths == null ? {} : { paths }), request_id: requestId }, false)) {
        clearTimeout(timeout);
        this.pendingGitShips.delete(requestId);
        reject(new Error("Canvas is offline; git ship was not sent."));
      }
    });
  }

  forkOutput(agentId: string): Promise<ForkOutputResult> {
    if (!this.supportsForkOutput) return Promise.reject(new Error("This Canvas daemon does not support fork output yet; restart it before forking."));
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Canvas is offline; fork output was not sent."));
    const requestId = globalThis.crypto?.randomUUID?.() ?? `fork-output-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingForkOutputs.delete(requestId);
        reject(new Error("Timed out waiting for fork output; check the worktree before retrying."));
      }, 30_000);
      this.pendingForkOutputs.set(requestId, { resolve, reject, timeout });
      if (!this.send({ cmd: "fork_output", agent_id: agentId, request_id: requestId }, false)) {
        clearTimeout(timeout);
        this.pendingForkOutputs.delete(requestId);
        reject(new Error("Canvas is offline; fork output was not sent."));
      }
    });
  }

  forkConversation(agentId: string, goal: string, includeTerminal: boolean, beforeSeq?: number, checkpointEventId?: string): Promise<ForkConversationResult> {
    if (!this.supportsConversationFork) return Promise.reject(new Error("This Canvas daemon does not support conversation fork yet; restart it before forking."));
    if (beforeSeq !== undefined && !this.supportsConversationForkBeforeSeq) return Promise.reject(new Error("This Canvas daemon cannot pin a conversation checkpoint; restart it before forking from a checkpoint."));
    if (checkpointEventId !== undefined && !this.supportsConversationForkCheckpointEvent) return Promise.reject(new Error("This Canvas daemon cannot verify the durable conversation checkpoint; restart it before forking from a checkpoint."));
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Canvas is offline; conversation fork was not sent."));
    const requestId = globalThis.crypto?.randomUUID?.() ?? `fork-conversation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingForkConversations.delete(requestId);
        reject(new Error("Timed out waiting for conversation fork; check the worktree before retrying."));
      }, 30_000);
      this.pendingForkConversations.set(requestId, { resolve, reject, timeout });
      const checkpointEvent = checkpointEventId && this.supportsConversationForkCheckpointEvent ? { checkpoint_event_id: checkpointEventId } : {};
      if (!this.send({ cmd: "fork_conversation", agent_id: agentId, goal, include_terminal: includeTerminal, ...(beforeSeq !== undefined ? { before_seq: beforeSeq } : {}), ...checkpointEvent, request_id: requestId }, false)) {
        clearTimeout(timeout);
        this.pendingForkConversations.delete(requestId);
        reject(new Error("Canvas is offline; conversation fork was not sent."));
      }
    });
  }

  get webPreviewCaptureSupported(): boolean {
    return this.supportsWebPreviewCapture;
  }

  captureWebPreview(boardId: string | undefined, url: string, width: number, height: number): Promise<WebPreviewCaptureResult> {
    if (!this.supportsWebPreviewCapture) return Promise.reject(new Error("This Canvas daemon does not support controlled browser capture yet; restart it before capturing."));
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Canvas is offline; controlled browser capture was not sent."));
    const requestId = globalThis.crypto?.randomUUID?.() ?? `web-capture-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingWebPreviewCaptures.delete(requestId);
        reject(new Error("Timed out waiting for controlled browser capture; check Artifacts before retrying."));
      }, 12_000);
      this.pendingWebPreviewCaptures.set(requestId, { resolve, reject, timeout });
      if (!this.send({ cmd: "web_preview_capture", board_id: boardId, url, width, height, request_id: requestId }, false)) {
        clearTimeout(timeout);
        this.pendingWebPreviewCaptures.delete(requestId);
        reject(new Error("Canvas is offline; controlled browser capture was not sent."));
      }
    });
  }

  async artifactCreate(boardId: string | undefined, kind: string, title: string, path?: string, text?: string): Promise<boolean> {
    return this.send({ cmd: "artifact_create", board_id: boardId, kind, title, path, text });
  }

  artifactDelete(artifactId: string) {
    this.send({ cmd: "artifact_delete", artifact_id: artifactId });
  }

  noteUpsert(noteId: string | null, boardId: string | undefined, col: string, text: string, pos?: number, due?: string): boolean {
    return this.send({ cmd: "note_upsert", note_id: noteId, board_id: boardId, col, text, pos, due });
  }

  noteDelete(noteId: string) {
    this.send({ cmd: "note_delete", note_id: noteId });
  }

  digest(boardId: string) {
    this.send({ cmd: "digest", board_id: boardId });
  }

  memoryRead(nodeId: string) {
    this.send({ cmd: "memory_read", node_id: nodeId });
  }

  memoryWrite(nodeId: string, text: string): Promise<void> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Canvas is offline; project memory was not saved."));
    }
    const requestId = globalThis.crypto?.randomUUID?.() ?? `memory-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingMemoryWrites.delete(requestId);
        reject(new Error("Timed out waiting for project memory to be saved."));
      }, 10_000);
      this.pendingMemoryWrites.set(requestId, { nodeId, text, resolve, reject, timeout });
      try {
        this.ws.send(JSON.stringify({ cmd: "memory_write", node_id: nodeId, text, request_id: requestId }));
      } catch (error) {
        clearTimeout(timeout);
        this.pendingMemoryWrites.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  memoryCardsRead(scopeId: string) {
    if (this.supportsMemoryCards) this.send({ cmd: "memory_cards_read", scope_id: scopeId });
    else this.handlers.onError?.("This Canvas daemon does not support typed memory cards.");
  }

  memoryCardsWrite(scopeId: string, cards: SnapshotMemoryCard[]): Promise<void> {
    if (!this.supportsMemoryCards) return Promise.reject(new Error("This Canvas daemon does not support typed memory cards."));
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Canvas is offline; memory cards were not saved."));
    const requestId = globalThis.crypto?.randomUUID?.() ?? `memory-cards-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pendingMemoryCardWrites.delete(requestId);
        reject(new Error("Timed out waiting for memory cards to be saved."));
      }, 10_000);
      this.pendingMemoryCardWrites.set(requestId, { resolve, reject, timeout });
      try {
        this.ws.send(JSON.stringify({ cmd: "memory_cards_write", scope_id: scopeId, cards, request_id: requestId }));
      } catch (error) {
        clearTimeout(timeout);
        this.pendingMemoryCardWrites.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  createAccount(cli: string, label: string, env?: string) {
    this.send({ cmd: "create_account", cli, label, env: env || null });
  }

  deleteAccount(accountId: string) {
    this.send({ cmd: "delete_account", account_id: accountId });
  }

  createWorkspace(name: string, repo: string, boardId?: string) {
    this.send({ cmd: "create_workspace", name, repo, board_id: boardId ?? null });
  }

  createBoard(name: string): boolean {
    return this.send({ cmd: "create_board", name });
  }

  moveToBoard(nodeId: string, boardId: string) {
    this.send({ cmd: "move_to_board", node_id: nodeId, board_id: boardId });
  }

  renameNode(nodeId: string, name: string) {
    this.send({ cmd: "rename_node", node_id: nodeId, name });
  }

  renameBoard(boardId: string, name: string) {
    this.send({ cmd: "rename_board", board_id: boardId, name });
  }

  deleteWorkspace(workspaceId: string) {
    this.send({ cmd: "delete_workspace", workspace_id: workspaceId });
  }

  deleteBoard(boardId: string) {
    this.send({ cmd: "delete_board", board_id: boardId });
  }

  deleteDelegation(edgeId: string) {
    this.send({ cmd: "delete_delegation", edge_id: edgeId });
  }

  diffDetail(agentId: string) {
    this.send({ cmd: "diff_detail", agent_id: agentId });
  }

  /** Raw keystrokes into the agent's PTY. */
  ptyInput(agentId: string, bytes: Uint8Array): boolean {
    return this.sendBinary(agentId, bytes);
  }

  coordinatorInput(agentId: string, canvasId: string, boardId: string, bytes: Uint8Array, requestId = coordinatorInputRequestId(), inputMode: "terminal_pty" | "prompt_text" = "terminal_pty"): Promise<CoordinatorInputResult> {
    if (this.pendingCoordinatorInputs.has(requestId)) return Promise.resolve({ status: "unconfirmed" });
    return new Promise((resolve) => {
      const finish = (result: CoordinatorInputResult) => {
        clearTimeout(timeout);
        this.pendingCoordinatorInputs.delete(requestId);
        resolve(result);
      };
      const timeout = window.setTimeout(() => {
        finish({ status: "unconfirmed", message: "The terminal did not confirm delivery in time." });
      }, COORDINATOR_INPUT_TIMEOUT_MS);
      this.pendingCoordinatorInputs.set(requestId, { agentId, finish });
      const sent = this.send({
        cmd: "coordinator_input", canvas_id: canvasId, board_id: boardId,
        agent_id: agentId, request_id: requestId, data: encodePtyInput(bytes), input_mode: inputMode,
      }, false);
      if (!sent) finish({ status: "rejected", message: "Terminal connection is offline; the message was not sent." });
    });
  }

  resize(agentId: string, cols: number, rows: number, requestId?: string): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.pendingPtyResizes.set(agentId, { cols, rows });
      this.reportTerminalOffline();
      return false;
    }
    this.pendingPtyResizes.delete(agentId);
    this.send({ cmd: "pty_resize", agent_id: agentId, cols, rows, request_id: requestId });
    return true;
  }

  /** The only way to kill: explicit destructive confirmation. */
  confirmDestructive(agentId: string, action: "kill" | "forget") {
    return this.send({ cmd: "confirm_destructive", agent_id: agentId, action });
  }

  moveNode(agentId: string, x: number, y: number) {
    this.send({ cmd: "move_node", agent_id: agentId, x, y });
  }

  createAutomation(a: {
    name: string;
    prompt: string;
    command: string;
    workspace_id?: string;
    permission?: string;
    idle_secs?: number;
    on_approval?: string;
    interval_secs?: number;
    account_id?: string;
    model?: string;
  }) {
    this.send({ cmd: "create_automation", ...a });
  }

  runAutomation(automationId: string): boolean {
    return this.send({ cmd: "run_automation", automation_id: automationId });
  }

  deleteAutomation(automationId: string) {
    this.send({ cmd: "delete_automation", automation_id: automationId });
  }

  setAutomationEnabled(automationId: string, enabled: boolean) {
    this.send({ cmd: "set_automation_enabled", automation_id: automationId, enabled });
  }

  createLoop(l: {
    board_id: string;
    target: string;
    instruction: string;
    trigger: string;
    interval_secs?: number;
    pattern?: string;
    max_runs?: number;
  }) {
    this.send({ cmd: "create_loop", ...l });
  }

  deleteLoop(loopId: string) {
    this.send({ cmd: "delete_loop", loop_id: loopId });
  }

  runLoop(loopId: string) {
    this.send({ cmd: "run_loop", loop_id: loopId });
  }

  setLoopEnabled(loopId: string, enabled: boolean) {
    this.send({ cmd: "set_loop_enabled", loop_id: loopId, enabled });
  }

  pauseAll(boardId?: string): boolean {
    return this.send({ cmd: "pause_all", board_id: boardId ?? null });
  }

  pauseAgent(agentId: string): boolean {
    return this.send({ cmd: "pause_agent", agent_id: agentId });
  }

  resumeAll(boardId?: string): boolean {
    return this.send({ cmd: "resume_all", board_id: boardId ?? null });
  }

  continueAgent(agentId: string): boolean {
    return this.send({ cmd: "continue_agent", agent_id: agentId });
  }

  /** Supervised-input gate: release the held payload to the PTY. */
  approveInput(agentId: string): Promise<boolean> {
    return Promise.resolve(this.send({ cmd: "approve_input", agent_id: agentId }));
  }

  /** Supervised-input gate: drop the held payload — agent never sees it. */
  denyInput(agentId: string): Promise<boolean> {
    return Promise.resolve(this.send({ cmd: "deny_input", agent_id: agentId }));
  }

  decideAcpPermission(
    agentId: string,
    permissionId: number,
    optionId: string,
    kind: AcpPermissionKind,
  ): Promise<boolean> {
    return Promise.resolve(this.send({
      cmd: "decide_acp_permission",
      agent_id: agentId,
      permission_id: permissionId,
      option_id: optionId,
      kind,
    }));
  }

  cancelAcpPermission(agentId: string, permissionId: number): Promise<boolean> {
    return Promise.resolve(this.send({
      cmd: "cancel_acp_permission",
      agent_id: agentId,
      permission_id: permissionId,
    }));
  }

  /** "Always allow" — move the agent up the permission ladder in place. */
  setPermission(agentId: string, permission: string): boolean {
    return this.send({ cmd: "set_permission", agent_id: agentId, permission });
  }

  delegate(from: string, name: string, command: string, task: string, cwd = ".", workspaceId?: string, permission?: string, accountId?: string, boardId?: string, initialInput?: string, requestId?: string): boolean {
    return this.send({ cmd: "delegate", from, name, command, task, cwd, workspace_id: workspaceId ?? null, permission: permission ?? null, account_id: accountId ?? null, board_id: boardId ?? null, initial_input: initialInput ?? null, request_id: requestId ?? null });
  }

  /** Re-launch an exited agent in its saved worktree — same id,
   * transcript and uncommitted work (durable-session resume). */
  respawnAgent(agentId: string) {
    this.send({ cmd: "respawn_agent", agent_id: agentId });
  }

  /** Ask the daemon to replay an (exited) agent's saved transcript
   * through the normal PTY output channel. */
  transcript(agentId: string) {
    this.send({ cmd: "transcript", agent_id: agentId });
  }
}
