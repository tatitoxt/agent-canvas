import type { Bot, BotAction, BotData } from "../store/bots";
// Tauri transport: same surface as CanvasClient but over native
// commands (invoke) + events (listen) instead of a WebSocket.
// Control payloads are identical ServerMsg JSON — one protocol, two transports.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  COORDINATOR_INPUT_TIMEOUT_MS,
  coordinatorInputRequestId,
  encodePtyInput,
  parseCoordinatorInputResult,
  type AcpPermissionKind,
  type ConnectorGrant,
  type ConnectorInventory,
  type ConnectorRecord,
  type CoordinatorInputResult,
  type ForkConversationResult,
  type ForkOutputResult,
  type GitShipResult,
  type GitShipTarget,
  type Handlers,
  type PlanTaskAction,
  type PlanTaskData,
  type SlackPostResult,
  type SnapshotMemoryCard,
  type ThreadEventsData,
  type WebPreviewCaptureResult,
  sha256Hex,
} from "./client";

const TAURI_VAULT_WRITE_TICKET_TEXT_BYTES = 1024 * 1024;
const TAURI_VAULT_WRITE_MAX_BYTES = 64 * 1024 * 1024;

const b64encode = (bytes: Uint8Array) => {
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
};

const b64decode = (s: string) =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

type VaultAssetTicket = { port: number; token: string };

export class TauriCanvasClient {
  private unlistens: UnlistenFn[] = [];
  private handlers: Handlers;
  private snapshotReady = false;
  private disposed = false;
  private ready: Promise<void>;
  private pendingPty: Array<{ agentId: string; bytes: Uint8Array }> = [];
  private reportedPtyFailures = new Set<string>();
  private pendingCoordinatorInputs = new Set<(result: CoordinatorInputResult) => void>();
  private vaultContentDigests = new Map<string, string>();
  private vaultPeeksInFlight = new Map<string, number>();

  constructor(handlers: Handlers) {
    this.handlers = handlers;
    // Install both event listeners before requesting the snapshot. The
    // snapshot command emits PTY scrollback while it builds that response;
    // queue those bytes until the store has reset existing live terminals.
    const ptyReady = listen<{ agent_id: string; data: string }>("canvas://pty", (ev) => {
      const item = { agentId: ev.payload.agent_id, bytes: b64decode(ev.payload.data) };
      if (this.snapshotReady) handlers.onPty(item.agentId, item.bytes);
      else this.pendingPty.push(item);
    }).then((u) => {
      if (this.disposed) u();
      else this.unlistens.push(u);
    });

    const controlReady = listen<unknown>("canvas://control", (ev) => {
      const msg = ev.payload as Parameters<Handlers["onControl"]>[0];
      if (msg.type === "vault_peeked" && msg.sha256) this.rememberVaultContentDigest(msg.dir ?? "", msg.path, msg.sha256);
      handlers.onControl(msg);
    }).then((u) => {
      if (this.disposed) u();
      else this.unlistens.push(u);
    });

    this.ready = Promise.all([ptyReady, controlReady]).then(async () => {
      let attempt = 0;
      while (true) {
        try {
          const snap = await invoke<unknown>("snapshot");
          handlers.onControl(snap as Parameters<Handlers["onControl"]>[0]);
          this.snapshotReady = true;
          this.pendingPty.splice(0).forEach(({ agentId, bytes }) => handlers.onPty(agentId, bytes));
          return;
        } catch (error) {
          if (attempt === 0) {
            const detail = error instanceof Error ? error.message : String(error);
            handlers.onError?.(`Initial board snapshot failed; retrying: ${detail}`);
          }
          const delay = Math.min(250 * 2 ** attempt, 5_000);
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    });
  }

  whenOpen(): Promise<void> {
    return this.ready;
  }
  isClosed(): boolean {
    return false;
  }

  dispose() {
    this.disposed = true;
    for (const finish of this.pendingCoordinatorInputs) {
      finish({ status: "unconfirmed", message: "The connection closed before the terminal confirmed delivery." });
    }
    this.unlistens.splice(0).forEach((unlisten) => unlisten());
  }

  private vaultContentDigestKey(dir: string, path: string): string {
    return JSON.stringify([dir, path]);
  }

  private rememberVaultContentDigest(dir: string, path: string, sha256: string) {
    this.vaultContentDigests.set(this.vaultContentDigestKey(dir, path), sha256);
  }

  /** A rejected invoke never reaches the control channel — without this the
   * click appears to do nothing (the commitless-~/Canvas spawn failure was
   * invisible for exactly this reason). Log for the record, then surface. */
  private reportFailure(op: string, error: unknown) {
    console.error(`[tauri] ${op} failed:`, error);
    const detail =
      typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
    this.handlers.onError?.(detail);
  }

  private reportPtyFailure(op: "pty_input" | "pty_resize", agentId: string, error: unknown) {
    const detail =
      typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
    const key = `${op}:${agentId}:${detail}`;
    if (this.reportedPtyFailures.has(key)) return;
    this.reportedPtyFailures.add(key);
    this.handlers.onControl({ type: "error", agent_id: agentId, message: detail });
    this.reportFailure(op, error);
  }

  private clearPtyFailures(op: "pty_input" | "pty_resize", agentId: string) {
    const prefix = `${op}:${agentId}:`;
    for (const key of this.reportedPtyFailures) {
      if (key.startsWith(prefix)) this.reportedPtyFailures.delete(key);
    }
  }

  setAgentChain(workspaceId: string, chain: string[]) {
    void invoke("set_agent_chain", { workspaceId, chain }).catch((e) =>
      this.reportFailure("set_agent_chain", e),
    );
  }

  get slackConnectorsSupported(): boolean {
    return true;
  }

  connectors(boardId: string): Promise<ConnectorInventory> {
    return invoke<ConnectorInventory>("connector_list", { boardId });
  }

  slackConnect(label: string, token: string, boardId: string): Promise<ConnectorRecord> {
    return invoke<ConnectorRecord>("slack_connect", { label, token, boardId });
  }

  slackDisconnect(connectorId: string, boardId: string): Promise<ConnectorRecord> {
    return invoke<ConnectorRecord>("slack_disconnect", { connectorId, boardId });
  }

  slackGrantCreate(input: {
    connectorId: string;
    channel: string;
    holderKind: string;
    holderId: string;
    boardId: string;
  }): Promise<ConnectorGrant> {
    return invoke<ConnectorGrant>("slack_grant_create", {
      connectorId: input.connectorId,
      channel: input.channel,
      holderKind: input.holderKind,
      holderId: input.holderId,
      boardId: input.boardId,
      mode: "allow_always",
    });
  }

  slackGrantSetEnabled(grantId: string, enabled: boolean): Promise<ConnectorGrant> {
    return invoke<ConnectorGrant>("slack_grant_set_enabled", { grantId, enabled });
  }

  get slackGrantDeleteSupported(): boolean {
    return true;
  }

  slackGrantDelete(grantId: string): Promise<ConnectorGrant> {
    return invoke<ConnectorGrant>("slack_grant_delete", { grantId });
  }

  slackPost(channel: string, text: string, connectorId?: string): Promise<SlackPostResult> {
    return invoke<{ connector_id: string; channel: string; ts: string; agent_id?: string | null }>("slack_post", {
      channel,
      text,
      connectorId: connectorId ?? null,
    }).then((result) => ({
      request_id: "native-slack-post",
      success: true,
      connector_id: result.connector_id,
      channel: result.channel,
      ts: result.ts,
      agent_id: result.agent_id ?? null,
      error: null,
    }));
  }

  get conversationForkBeforeSeqSupported(): boolean {
    return true;
  }

  get allBoardBotRunsSupported(): boolean {
    return true;
  }

  bots(board: string, action: BotAction): Promise<BotData> {
    return invoke<BotData>("bots", { board, action });
  }

  planTasks(action: PlanTaskAction): Promise<PlanTaskData> {
    return invoke<PlanTaskData>("plan_tasks", { action });
  }

  get agentThreadsSupported(): boolean {
    return true;
  }

  get agentThreadLiveSupported(): boolean {
    return true;
  }

  threadEvents(agentId: string, afterSeq = 0, limit = 200, threadId?: string, tail = false): Promise<ThreadEventsData> {
    return invoke<ThreadEventsData>("thread_events", { agentId, afterSeq, limit, threadId, tail });
  }

  threadClear(agentId: string): Promise<number> {
    return invoke<number>("thread_clear", { agentId });
  }

  taskBranches(workspaceId?: string): Promise<string[]> {
    return invoke<string[]>("task_branches", { workspaceId: workspaceId ?? null });
  }

  spawnAgent(name: string, command: string, cwd = ".", workspaceId?: string, permission?: string, boardId?: string, accountId?: string, initialInput?: string, baseRef?: string, botTaskId?: string, planTaskId?: number, botLaunch?: { bot: Bot; ticket?: string }): boolean {
    void invoke("spawn_agent", { ...(baseRef && { baseRef }), name, command, cwd, workspaceId: workspaceId ?? null, permission: permission ?? null, boardId: boardId ?? null, accountId: accountId ?? null, initialInput: initialInput ?? null, botTaskId: botTaskId ?? null, bot: botLaunch?.bot ?? null, botTicket: botLaunch?.ticket ?? null, planTaskId: planTaskId ?? null }).catch(
      (e) => {
        this.handlers.onSpawnError?.(name);
        this.reportFailure("spawn_agent", e);
      },
    );
    return true;
  }

  resumeAgent(agentId: string) {
    void invoke("resume_agent", { agentId }).catch((e) => this.reportFailure("resume_agent", e));
  }
  freshAgentSession(agentId: string) {
    void invoke("fresh_agent_session", { agentId }).catch((e) => this.reportFailure("fresh_agent_session", e));
  }

  createWorkspace(name: string, repo: string, boardId?: string) {
    void invoke("create_workspace", { name, repo, boardId: boardId ?? null }).catch(console.error);
  }

  ptyInput(agentId: string, bytes: Uint8Array): boolean {
    if (this.disposed) return false;
    void this.submitPtyInput(agentId, bytes);
    return true;
  }

  async submitPtyInput(agentId: string, bytes: Uint8Array): Promise<boolean> {
    if (this.disposed) return false;
    try {
      await invoke("pty_input", { agentId, data: b64encode(bytes) });
      this.clearPtyFailures("pty_input", agentId);
      return true;
    } catch (error) {
      this.reportPtyFailure("pty_input", agentId, error);
      return false;
    }
  }

  coordinatorInput(agentId: string, canvasId: string, boardId: string, bytes: Uint8Array, requestId = coordinatorInputRequestId(), inputMode: "terminal_pty" | "prompt_text" = "terminal_pty"): Promise<CoordinatorInputResult> {
    if (this.disposed) {
      return Promise.resolve({ status: "rejected", message: "Terminal connection is offline; the message was not sent." });
    }
    const args = { agentId, canvasId, boardId, requestId, data: encodePtyInput(bytes), inputMode };
    return new Promise((resolve) => {
      const finish = (result: CoordinatorInputResult) => {
        if (!this.pendingCoordinatorInputs.delete(finish)) return;
        clearTimeout(timeout);
        resolve(result);
      };
      const timeout = window.setTimeout(() => {
        finish({ status: "unconfirmed", message: "The terminal did not confirm delivery in time." });
      }, COORDINATOR_INPUT_TIMEOUT_MS);
      this.pendingCoordinatorInputs.add(finish);
      const unconfirmed = () =>
        finish({ status: "unconfirmed", message: "The native connection could not confirm delivery." });
      try {
        void invoke<unknown>("coordinator_input", args).then(
          (result) => finish(parseCoordinatorInputResult(result)),
          unconfirmed,
        );
      } catch {
        unconfirmed();
      }
    });
  }


  resize(agentId: string, cols: number, rows: number, requestId?: string): Promise<boolean> {
    return invoke("pty_resize", { agentId, cols, rows }).then(() => {
      this.clearPtyFailures("pty_resize", agentId);
      if (requestId) this.handlers.onControl({ type: "pty_resized", agent_id: agentId, request_id: requestId });
      return true;
    }, (error) => {
      this.reportPtyFailure("pty_resize", agentId, error);
      return false;
    });
  }

  confirmDestructive(agentId: string, action: "kill" | "forget") {
    void invoke("confirm_destructive", { agentId, action }).catch((error) =>
      this.reportFailure("confirm destructive action", error),
    );
    return true;
  }

  moveNode(agentId: string, x: number, y: number) {
    void invoke("move_node", { agentId, x, y }).catch(console.error);
  }

  async approveInput(agentId: string): Promise<boolean> {
    try {
      await invoke("approve_input", { agentId });
      return true;
    } catch (error) {
      this.reportFailure("approve_input", error);
      return false;
    }
  }

  async denyInput(agentId: string): Promise<boolean> {
    try {
      await invoke("deny_input", { agentId });
      return true;
    } catch (error) {
      this.reportFailure("deny_input", error);
      return false;
    }
  }

  async decideAcpPermission(
    agentId: string,
    permissionId: number,
    optionId: string,
    kind: AcpPermissionKind,
  ): Promise<boolean> {
    try {
      await invoke("decide_acp_permission", { agentId, permissionId, optionId, kind });
      return true;
    } catch (error) {
      this.reportFailure("decide_acp_permission", error);
      return false;
    }
  }

  async cancelAcpPermission(agentId: string, permissionId: number): Promise<boolean> {
    try {
      await invoke("cancel_acp_permission", { agentId, permissionId });
      return true;
    } catch (error) {
      this.reportFailure("cancel_acp_permission", error);
      return false;
    }
  }

  async setPermission(agentId: string, permission: string): Promise<boolean> {
    try {
      await invoke("set_permission", { agentId, permission });
      return true;
    } catch (error) {
      this.reportFailure("set permission", error);
      return false;
    }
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
    void invoke("create_automation", {
      name: a.name,
      prompt: a.prompt,
      command: a.command,
      workspaceId: a.workspace_id ?? null,
      permission: a.permission ?? null,
      idleSecs: a.idle_secs ?? null,
      onApproval: a.on_approval ?? null,
      intervalSecs: a.interval_secs ?? null,
      accountId: a.account_id ?? null,
      model: a.model ?? null,
    }).catch(console.error);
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
    void invoke("create_loop", {
      boardId: l.board_id,
      target: l.target,
      instruction: l.instruction,
      trigger: l.trigger,
      intervalSecs: l.interval_secs ?? null,
      pattern: l.pattern ?? null,
      max_runs: l.max_runs ?? null,
    }).catch(console.error);
  }

  deleteLoop(loopId: string) {
    void invoke("delete_loop", { loopId }).catch(console.error);
  }

  runLoop(loopId: string) {
    void invoke("run_loop", { loopId }).catch(console.error);
  }

  setLoopEnabled(loopId: string, enabled: boolean) {
    void invoke("set_loop_enabled", { loopId, enabled }).catch(console.error);
  }

  async pauseAll(boardId?: string): Promise<boolean> {
    try {
      const affected = await invoke<number>("pause_all", { boardId: boardId ?? null });
      this.reportAgentControl("paused", null, affected);
      return true;
    } catch (error) {
      this.reportFailure("pause_all", error);
      return false;
    }
  }

  async pauseAgent(agentId: string): Promise<boolean> {
    try {
      const affected = await invoke<number>("pause_agent", { agentId });
      this.reportAgentControl("paused", agentId, affected);
      return true;
    } catch (error) {
      this.reportFailure("pause_agent", error);
      return false;
    }
  }

  async resumeAll(boardId?: string): Promise<boolean> {
    try {
      const affected = await invoke<number>("resume_all", { boardId: boardId ?? null });
      this.reportAgentControl("resumed", null, affected);
      return true;
    } catch (error) {
      this.reportFailure("resume_all", error);
      return false;
    }
  }

  async continueAgent(agentId: string): Promise<boolean> {
    try {
      const affected = await invoke<number>("continue_agent", { agentId });
      this.reportAgentControl("resumed", agentId, affected);
      return true;
    } catch (error) {
      this.reportFailure("continue_agent", error);
      return false;
    }
  }

  private reportAgentControl(action: string, agentId: string | null, affected: number) {
    this.handlers.onControl({ type: "agent_control_result", agent_id: agentId, action, affected });
  }

  async runAutomation(automationId: string): Promise<boolean> {
    try {
      await invoke("run_automation", { automationId });
      return true;
    } catch (error) {
      this.reportFailure("run automation", error);
      return false;
    }
  }

  deleteAutomation(automationId: string) {
    void invoke("delete_automation", { automationId }).catch(console.error);
  }

  setAutomationEnabled(automationId: string, enabled: boolean) {
    void invoke("set_automation_enabled", { automationId, enabled }).catch(console.error);
  }

  delegate(from: string, name: string, command: string, task: string, cwd = ".", workspaceId?: string, permission?: string, accountId?: string, boardId?: string, initialInput?: string, requestId?: string): boolean {
    void invoke("delegate", { from, name, command, task, cwd, workspaceId: workspaceId ?? null, permission: permission ?? null, accountId: accountId ?? null, boardId: boardId ?? null, initialInput: initialInput ?? null, requestId: requestId ?? null }).catch((e) => {
      const message = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
      if (requestId) this.handlers.onControl({ type: "delegation_rejected", request_id: requestId, from, name, message });
      else this.reportFailure("delegate", e);
    });
    return true;
  }

  studioDoc(boardId?: string) {
    void invoke("studio_doc", { boardId: boardId ?? "main" }).catch((error) =>
      this.reportFailure("studio_doc", error),
    );
    return true;
  }

  vaultList(dir: string, requestId: string): boolean {
    void invoke<string[]>("vault_list", { dir }).then(
      (entries) => this.handlers.onControl({ type: "vault_list_result", dir, request_id: requestId, entries, error: null }),
      (error) => this.handlers.onControl({ type: "vault_list_result", dir, request_id: requestId, entries: null, error: String(error) }),
    );
    return true;
  }

  repoTree(dir: string) {
    void invoke("repo_tree", { dir }).catch(console.error);
  }

  repoRead(dir: string, path: string) {
    void invoke("repo_read", { dir, path }).catch(console.error);
  }

  repoWrite(dir: string, path: string, text: string, baseText: string) {
    void invoke("repo_write", { dir, path, text, baseText }).catch(console.error);
  }

  private legacyVaultRead(dir: string, path: string, requestId?: string) {
    void invoke("vault_read", { dir, path, requestId }).catch((error) => {
      if (requestId) this.handlers.onControl({
        type: "vault_read_result", request_id: requestId, dir, path, text: null, error: String(error),
      });
      else this.reportFailure("vault_read", error);
    });
  }

  vaultRead(dir: string, path: string, requestId?: string): boolean {
    if (!requestId) {
      this.legacyVaultRead(dir, path, requestId);
      return true;
    }
    const legacyFallback = () => this.legacyVaultRead(dir, path, requestId);
    const emitError = (error: unknown) => {
      const detail = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
      this.handlers.onControl({
        type: "vault_read_result", request_id: requestId, dir, path, text: null, error: detail,
      });
    };
    void invoke<VaultAssetTicket>("vault_read_ticket", { dir, path }).then(async (ticket) => {
      const url = `http://127.0.0.1:${ticket.port}/api/vault-read?ticket=${encodeURIComponent(ticket.token)}`;
      let response: Response;
      try {
        response = await fetch(url);
      } catch {
        // Reads are idempotent, so a dead embedded server can safely fall
        // back to the legacy invoke without risking a double write.
        legacyFallback();
        return;
      }
      if (!response.ok) {
        emitError((await response.text().catch(() => "")).trim() || `vault read failed (${response.status})`);
        return;
      }
      let text: string;
      try {
        text = await response.text();
      } catch {
        legacyFallback();
        return;
      }
      this.handlers.onControl({
        type: "vault_read_result", request_id: requestId, dir, path, text, error: null,
      });
    }, (error) => {
      const detail = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
      if (detail.includes("embedded vault asset server unavailable")) legacyFallback();
      else emitError(detail);
    });
    return true;
  }

  vaultPeek(dir: string, path: string) {
    const key = this.vaultContentDigestKey(dir, path);
    const now = performance.now();
    const startedAt = this.vaultPeeksInFlight.get(key);
    // The pin action and the mounted node's first tick can request the same
    // note together. Keep that overlap to one transfer, with a time bound so
    // a stuck invoke cannot freeze refreshes beyond the startup burst.
    if (startedAt !== undefined && now - startedAt < 1_200) return;
    this.vaultPeeksInFlight.set(key, now);
    const finish = () => {
      if (this.vaultPeeksInFlight.get(key) === now) this.vaultPeeksInFlight.delete(key);
    };
    const baseSha256 = this.vaultContentDigests.get(key);
    const legacyFallback = () => {
      void invoke("vault_peek", { dir, path, baseSha256: baseSha256 ?? null }).catch(console.error).finally(finish);
    };
    // Once the digest of the copy we already rendered is known, a tiny invoke
    // is enough: native code answers only when disk actually differs. The
    // first large read still uses the streaming ticket path below.
    if (baseSha256) {
      legacyFallback();
      return;
    }
    void invoke<VaultAssetTicket>("vault_read_ticket", { dir, path }).then(async (ticket) => {
      const url = `http://127.0.0.1:${ticket.port}/api/vault-read?ticket=${encodeURIComponent(ticket.token)}`;
      let response: Response;
      try {
        response = await fetch(url);
      } catch {
        legacyFallback();
        return;
      }
      if (!response.ok) {
        this.handlers.onError?.((await response.text().catch(() => "")).trim() || `vault note failed (${response.status})`);
        return;
      }
      let text: string;
      try {
        text = await response.text();
      } catch {
        legacyFallback();
        return;
      }
      const sha256 = response.headers.get("x-canvas-vault-sha256") ?? await sha256Hex(text);
      this.rememberVaultContentDigest(dir, path, sha256);
      this.handlers.onControl({ type: "vault_peeked", dir, path, text, sha256 });
    }, (error) => {
      const detail = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
      if (detail.includes("embedded vault asset server unavailable")) legacyFallback();
      else this.handlers.onError?.(`Vault note could not be loaded: ${detail}`);
    }).finally(finish);
  }

  vaultAsset(dir: string, path: string) {
    const legacyFallback = () => {
      void invoke("vault_asset", { dir, path }).catch((error) => this.reportFailure("vault_asset", error));
    };
    void invoke<VaultAssetTicket>("vault_asset_ticket", { dir, path }).then(
      (ticket) => {
        const url = `http://127.0.0.1:${ticket.port}/api/vault-asset?ticket=${encodeURIComponent(ticket.token)}`;
        void fetch(url)
          .then(async (response) => {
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
            console.warn("[tauri] vault asset stream failed; trying base64 fallback", error);
            legacyFallback();
          });
      },
      (error) => {
        const detail = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
        if (detail.includes("embedded vault asset server unavailable")) {
          legacyFallback();
          return;
        }
        this.handlers.onError?.(`Vault attachment could not be loaded: ${detail}`);
      },
    );
  }

  vaultAppend(dir: string, path: string, text: string): boolean {
    void invoke("vault_append", { dir, path, text }).catch((error) => {
      this.reportFailure("vault_append", error);
    });
    return true;
  }

  async vaultWrite(dir: string, path: string, text: string, baseText?: string, createOnly = false, recreateMissing = false): Promise<boolean> {
    const textBytes = new TextEncoder().encode(text);
    if (textBytes.byteLength > TAURI_VAULT_WRITE_TICKET_TEXT_BYTES) {
      if (textBytes.byteLength > TAURI_VAULT_WRITE_MAX_BYTES) {
        throw new Error("Vault notes over 64 MiB cannot be saved from the board yet.");
      }
      const baseSha256 = baseText === undefined ? undefined : await sha256Hex(baseText);
      if (baseText === undefined || baseSha256) {
        let ticket: VaultAssetTicket;
        try {
          ticket = await invoke<VaultAssetTicket>("vault_write_ticket", {
            dir, path, baseSha256: baseSha256 ?? null, createOnly, recreateMissing,
          });
        } catch (error) {
          const detail = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
          if (!detail.includes("embedded vault asset server unavailable")) throw error;
          await invoke("vault_write", { dir, path, text, baseText: baseText ?? null, createOnly, recreateMissing });
          return true;
        }
        const url = `http://127.0.0.1:${ticket.port}/api/vault-write?ticket=${encodeURIComponent(ticket.token)}`;
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "text/plain; charset=utf-8" },
          body: textBytes,
          cache: "no-store",
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).trim();
          throw new Error(detail || `Vault note could not be saved (HTTP ${response.status}).`);
        }
        return true;
      }
    }
    await invoke("vault_write", { dir, path, text, baseText: baseText ?? null, createOnly, recreateMissing });
    return true;
  }

  async vaultWriteAsset(dir: string, path: string, data: string): Promise<{ path: string; confirmed: boolean }> {
    await invoke("vault_write_asset", { dir, path, data });
    return { path, confirmed: true };
  }

  async vaultDelete(dir: string, path: string): Promise<void> {
    await invoke("vault_delete", { dir, path });
  }
  async vaultRename(dir: string, path: string, newPath: string): Promise<void> {
    await invoke("vault_rename", { dir, path, newPath });
  }
  vaultGraph(dir: string) {
    void invoke("vault_graph", { dir }).catch(console.error);
  }
  vaultDiscover() {
    void invoke("vault_discover").catch(console.error);
  }
  vaultRegister(dir: string) {
    void invoke("vault_register", { dir }).catch(console.error);
  }
  obsidianBridgeInstall(dir: string): boolean {
    void invoke("obsidian_bridge_install", { dir }).catch((error) => this.reportFailure("obsidian_bridge_install", error));
    return true;
  }
  obsidianBridgeStatus(dir: string): boolean {
    void invoke("obsidian_bridge_status", { dir }).catch((error) => this.reportFailure("obsidian_bridge_status", error));
    return true;
  }
  obsidianBridgeCommand(dir: string, id: string, commandType: "open_note" | "create_or_open_note" | "sync_now", path?: string, create = false): boolean {
    void invoke("obsidian_bridge_command", { dir, id, commandType, path: path ?? null, create }).catch((error) => this.reportFailure("obsidian_bridge_command", error));
    return true;
  }
  openObsidian(vaultDir: string, path: string): Promise<void> {
    return invoke("open_obsidian", { vaultDir, path });
  }
  async defaultVaultDir(): Promise<string | null> {
    try {
      return await invoke<string | null>("default_vault_dir");
    } catch {
      return null;
    }
  }

  vaultSearch(dir: string, query: string) {
    void invoke("vault_search", { dir, query }).catch(console.error);
  }

  gitPush(agentId: string) {
    void invoke("git_push", { agentId }).catch(console.error);
  }


  supportsSelectiveGitShip(): boolean {
    return true;
  }

  async gitShip(agentId: string, target: GitShipTarget, message?: string, paths?: string[] | null): Promise<GitShipResult> {
    const result = await invoke<Omit<GitShipResult, "agent_id" | "target" | "request_id">>("git_ship", {
      agentId,
      target,
      message: message?.trim() || null,
      title: null,
      body: null,
      paths: paths ?? null,
    });
    return { ...result, agent_id: agentId, target, request_id: null };
  }

  async forkOutput(agentId: string): Promise<ForkOutputResult> {
    const result = await invoke<Omit<ForkOutputResult, "agent_id" | "request_id">>("fork_output", { agentId });
    return { ...result, agent_id: agentId, request_id: null };
  }

  async forkConversation(agentId: string, goal: string, includeTerminal: boolean, beforeSeq?: number, checkpointEventId?: string): Promise<ForkConversationResult> {
    const result = await invoke<Omit<ForkConversationResult, "agent_id" | "request_id">>("fork_conversation", { agentId, goal, includeTerminal, beforeSeq: beforeSeq ?? null, checkpointEventId: checkpointEventId ?? null });
    return { ...result, agent_id: agentId, request_id: null };
  }

  get webPreviewCaptureSupported(): boolean {
    return true;
  }

  async captureWebPreview(boardId: string | undefined, url: string, width: number, height: number): Promise<WebPreviewCaptureResult> {
    const result = await invoke<Pick<WebPreviewCaptureResult, "success" | "artifact_id" | "path" | "width" | "height" | "byte_len">>("web_preview_capture", { boardId, url, width, height });
    return { ...result, url, request_id: null, error: null };
  }

  async artifactCreate(boardId: string | undefined, kind: string, title: string, path?: string, text?: string): Promise<boolean> {
    try {
      await invoke("artifact_create", { boardId, kind, title, path, text });
      return true;
    } catch (error) {
      this.handlers.onError?.(`artifact create failed: ${String(error)}`);
      return false;
    }
  }

  async artifactAsset(artifactId: string): Promise<string> {
    const asset = await invoke<{ mime: string; data_base64: string }>("artifact_asset", { artifactId });
    return URL.createObjectURL(new Blob([b64decode(asset.data_base64)], { type: asset.mime }));
  }

  artifactDelete(artifactId: string) {
    void invoke("artifact_delete", { artifactId }).catch(console.error);
  }

  noteUpsert(noteId: string | null, boardId: string | undefined, col: string, text: string, pos?: number, due?: string): boolean {
    void invoke("note_upsert", { noteId, boardId, col, text, pos, due }).catch((error) => {
      this.reportFailure("note_upsert", error);
    });
    return true;
  }

  noteDelete(noteId: string) {
    void invoke("note_delete", { noteId }).catch(console.error);
  }

  digest(boardId: string) {
    void invoke("session_digest", { boardId }).catch(console.error);
  }

  memoryRead(nodeId: string) {
    void invoke("memory_read", { nodeId })
      .then((text) =>
        this.handlers.onControl({ type: "memory", node_id: nodeId, text: text as string } as Parameters<Handlers["onControl"]>[0]),
      )
      .catch(console.error);
  }

  memoryWrite(nodeId: string, text: string): Promise<void> {
    return invoke("memory_write", { nodeId, text });
  }

  memoryCardsRead(scopeId: string) {
    void invoke("memory_cards_read", { scopeId }).catch(console.error);
  }

  memoryCardsWrite(scopeId: string, cards: SnapshotMemoryCard[]) {
    return invoke("memory_cards_write", { scopeId, cards });
  }

  createAccount(cli: string, label: string, env?: string) {
    void invoke("create_account", { cli, label, env: env || null }).catch(console.error);
  }

  deleteAccount(accountId: string) {
    void invoke("delete_account", { accountId }).catch(console.error);
  }

  createBoard(name: string): boolean {
    void invoke("create_board", { name }).catch((error) => {
      this.reportFailure("create_board", error);
    });
    return true;
  }

  moveToBoard(nodeId: string, boardId: string) {
    invoke("move_to_board", { nodeId, boardId }).catch(console.error);
  }

  renameNode(nodeId: string, name: string) {
    invoke("rename_node", { nodeId, name }).catch(console.error);
  }

  renameBoard(boardId: string, name: string) {
    invoke("rename_board", { boardId, name }).catch(console.error);
  }

  deleteWorkspace(workspaceId: string) {
    return invoke("delete_workspace", { workspaceId }) as Promise<unknown>;
  }

  deleteBoard(boardId: string) {
    invoke("delete_board", { boardId }).catch(console.error);
  }

  deleteDelegation(edgeId: string) {
    invoke("delete_delegation", { edgeId }).catch(console.error);
  }

  diffDetail(agentId: string) {
    invoke("diff_detail", { agentId }).catch(console.error);
  }

  respawnAgent(agentId: string) {
    void invoke("respawn_agent", { agentId }).catch(console.error);
  }
  transcript(agentId: string) {
    void invoke("transcript", { agentId }).catch(console.error);
  }
}

export const isTauri = () =>
  typeof window !== "undefined" &&
  "__TAURI_INTERNALS__" in window;

export type ChromeBookmark = { name: string; url: string; folder: string | null };

/** Local Chrome bookmark bar — desktop shell only; [] when unavailable. */
export const chromeBookmarks = (): Promise<ChromeBookmark[]> =>
  invoke<ChromeBookmark[]>("chrome_bookmarks").catch(() => []);
