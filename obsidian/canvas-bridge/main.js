const { Plugin, Notice, normalizePath } = require("obsidian");
const fs = require("fs");
const path = require("path");

const PROTOCOL = 1;
const VERSION = "0.1.2";
const PLUGIN_ID = "canvas-bridge";
const HEARTBEAT_MS = 5000;
const GRAPH_DEBOUNCE_MS = 1500;
const MAX_OUTBOX_FILES = 50;

function jsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function isMarkdownFile(file) {
  return file && file.extension === "md";
}

function normalizeNotePath(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("command path must be a non-empty string");
  const normalized = normalizePath(value.trim().replace(/\\/g, "/"));
  const parts = normalized.split("/").filter(Boolean);
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    parts.some((part) => part === ".." || part === "." || part.startsWith(".")) ||
    !normalized.toLowerCase().endsWith(".md")
  ) {
    throw new Error("command path must stay inside the vault markdown notes");
  }
  return normalized;
}

module.exports = class CanvasBridgePlugin extends Plugin {
  async onload() {
    const adapter = this.app.vault.adapter;
    if (typeof adapter.getBasePath !== "function") {
      new Notice("Canvas Bridge requires the desktop filesystem adapter");
      return;
    }

    this.vaultBasePath = adapter.getBasePath();
    this.bridgeDir = path.join(this.vaultBasePath, this.app.vault.configDir, "plugins", PLUGIN_ID);
    this.inboxDir = path.join(this.bridgeDir, "inbox");
    this.outboxDir = path.join(this.bridgeDir, "outbox");
    this.statePath = path.join(this.bridgeDir, "bridge-state.json");
    this.graphPath = path.join(this.bridgeDir, "bridge-graph.json");
    this.lastVaultEvent = null;
    this.lastCommand = null;
    this.processedCommands = new Set(await this.loadData() ?? []);

    for (const dir of [this.bridgeDir, this.inboxDir, this.outboxDir]) fs.mkdirSync(dir, { recursive: true });

    try {
      this.inboxWatcher = fs.watch(this.inboxDir, () => void this.processInbox());
    } catch (error) {
      console.warn("Canvas Bridge inbox watch unavailable; falling back to polling", error);
    }

    this.registerEvent(this.app.workspace.on("file-open", () => this.writeStateSoon("file-open")));
    this.registerEvent(this.app.vault.on("create", (file) => this.recordVaultEvent("create", file)));
    this.registerEvent(this.app.vault.on("modify", (file) => this.recordVaultEvent("modify", file)));
    this.registerEvent(this.app.vault.on("delete", (file) => this.recordVaultEvent("delete", file)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.recordVaultEvent("rename", file, oldPath)));
    this.registerEvent(this.app.metadataCache.on("changed", () => this.writeGraphSoon()));
    this.registerEvent(this.app.metadataCache.on("resolve", () => this.writeGraphSoon()));

    await this.writeState("loaded");
    this.writeGraphSoon();
    this.registerInterval(window.setInterval(() => {
      void this.processInbox();
      void this.writeState("heartbeat");
      this.pruneOutbox();
      this.pruneClaims();
    }, HEARTBEAT_MS));
    void this.processInbox();
    this.pruneClaims();
  }

  recordVaultEvent(kind, file, oldPath) {
    // Content mirroring only cares about markdown modifications, but folder
    // and attachment create/rename/delete events still change the vault tree
    // Canvas lists. Record those structural events as well.
    if (kind === "modify" && !isMarkdownFile(file)) return;
    this.lastVaultEvent = {
      kind,
      path: file.path,
      ...(oldPath ? { oldPath } : {}),
      at: new Date().toISOString(),
    };
    this.writeGraphSoon();
    this.writeStateSoon(`vault-${kind}`);
  }

  writeGraphSoon() {
    window.clearTimeout(this.graphTimer);
    this.graphTimer = window.setTimeout(() => void this.writeGraph(), GRAPH_DEBOUNCE_MS);
  }

  writeStateSoon(reason) {
    window.clearTimeout(this.stateTimer);
    this.stateTimer = window.setTimeout(() => void this.writeState(reason), 150);
  }

  activeMarkdownPath() {
    const file = this.app.workspace.getActiveFile();
    return isMarkdownFile(file) ? file.path : null;
  }

  async writeState(reason) {
    const state = {
      protocol: PROTOCOL,
      plugin: PLUGIN_ID,
      version: VERSION,
      vaultName: this.app.vault.getName(),
      heartbeatAt: new Date().toISOString(),
      reason,
      activeFile: this.activeMarkdownPath(),
      capabilities: ["state", "graph", "open_note", "create_or_open_note", "sync_now"],
      lastVaultEvent: this.lastVaultEvent,
      lastCommand: this.lastCommand,
    };
    try {
      jsonAtomic(this.statePath, state);
    } catch (error) {
      console.error("Canvas Bridge state write failed", error);
    }
  }

  async writeGraph() {
    try {
      jsonAtomic(this.graphPath, {
        protocol: PROTOCOL,
        updatedAt: new Date().toISOString(),
        vaultName: this.app.vault.getName(),
        resolvedLinks: this.app.metadataCache.resolvedLinks ?? {},
        unresolvedLinks: this.app.metadataCache.unresolvedLinks ?? {},
      });
    } catch (error) {
      console.error("Canvas Bridge graph write failed", error);
    }
  }

  async ensureParentFolders(notePath) {
    const parts = notePath.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  async openNote(notePath, create) {
    let file = this.app.vault.getAbstractFileByPath(notePath);
    if (!file && create) {
      await this.ensureParentFolders(notePath);
      file = await this.app.vault.create(notePath, "");
    }
    if (!file || !isMarkdownFile(file)) throw new Error(`note not found: ${notePath}`);
    const leaf = this.app.workspace.getLeaf(false);
    this.app.workspace.setActiveLeaf(leaf, true, true);
    await leaf.openFile(file);
    return file.path;
  }

  async executeCommand(command) {
    const notePath = command.path == null ? null : normalizeNotePath(command.path);
    if (command.type === "open_note" || command.type === "create_or_open_note") {
      if (!notePath) throw new Error("open_note requires path");
      const opened = await this.openNote(notePath, command.type === "create_or_open_note" || command.create === true);
      return { opened };
    }
    if (command.type === "sync_now") {
      await this.writeState("sync-now");
      await this.writeGraph();
      return { synced: true };
    }
    throw new Error(`unsupported command: ${String(command.type)}`);
  }

  claimInboxFile(file) {
    const claim = `${file}.claim`;
    try {
      fs.closeSync(fs.openSync(claim, "wx"));
      return claim;
    } catch {
      try {
        const age = Date.now() - fs.statSync(claim).mtimeMs;
        if (age > 60_000) {
          fs.unlinkSync(claim);
          fs.closeSync(fs.openSync(claim, "wx"));
          return claim;
        }
      } catch {
        // Another plugin instance is processing this command, or the stale
        // claim disappeared while it was being inspected.
      }
      return null;
    }
  }

  async processInbox() {
    if (this.processingInbox) {
      this.inboxPending = true;
      return;
    }
    this.processingInbox = true;
    this.inboxPending = false;
    let names;
    try {
      names = fs.readdirSync(this.inboxDir).filter((name) => name.endsWith(".json")).sort().slice(0, 20);
    } catch {
      this.processingInbox = false;
      return;
    }
    try {
      for (const name of names) {
        const file = path.join(this.inboxDir, name);
        const claim = this.claimInboxFile(file);
        if (!claim) continue;
        let command = null;
        let error = null;
        try {
          command = JSON.parse(fs.readFileSync(file, "utf8"));
          if (command.protocol !== PROTOCOL) throw new Error(`unsupported protocol: ${String(command.protocol)}`);
          if (typeof command.id !== "string" || !command.id) throw new Error("command requires id");
          if (!this.processedCommands.has(command.id)) {
            const result = await this.executeCommand(command);
            command.result = result;
            this.processedCommands.add(command.id);
            const trimmed = [...this.processedCommands].slice(-200);
            this.processedCommands = new Set(trimmed);
            try {
              await this.saveData(trimmed);
            } catch (saveError) {
              console.error("Canvas Bridge command history could not be persisted", saveError);
            }
          }
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught);
        }

        const id = command && typeof command.id === "string" && command.id ? command.id : name.replace(/\.json$/, "");
        const ack = {
          protocol: PROTOCOL,
          id,
          type: command && typeof command.type === "string" ? command.type : "invalid",
          ok: !error,
          ...(error ? { error } : {}),
          ...(command && command.result ? { result: command.result } : {}),
          activeFile: this.activeMarkdownPath(),
          at: new Date().toISOString(),
        };
        this.lastCommand = {
          id,
          type: command && typeof command.type === "string" ? command.type : "invalid",
          ok: !error,
          at: ack.at,
          ...(error ? { error } : {}),
        };
        try {
          jsonAtomic(path.join(this.outboxDir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`), ack);
          fs.unlinkSync(file);
        } catch (caught) {
          console.error("Canvas Bridge acknowledgement failed", caught);
        }
        try {
          fs.unlinkSync(claim);
        } catch {
          // A missing claim is harmless; the next stale-claim pass can clean it.
        }
        void this.writeState("command");
      }
    } finally {
      this.processingInbox = false;
      if (this.inboxPending) void this.processInbox();
    }
  }

  pruneClaims() {
    try {
      for (const name of fs.readdirSync(this.inboxDir).filter((entry) => entry.endsWith(".json.claim"))) {
        const file = path.join(this.inboxDir, name);
        const commandFile = file.slice(0, -".claim".length);
        if (!fs.existsSync(commandFile)) fs.unlinkSync(file);
      }
    } catch {
      // Best-effort cleanup only.
    }
  }

  pruneOutbox() {
    try {
      const entries = fs.readdirSync(this.outboxDir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => {
          const file = path.join(this.outboxDir, name);
          return { file, mtimeMs: fs.statSync(file).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const [index, entry] of entries.entries()) {
        if (index >= MAX_OUTBOX_FILES || entry.mtimeMs < cutoff) fs.unlinkSync(entry.file);
      }
    } catch {
      // Best-effort cleanup only.
    }
  }

  onunload() {
    window.clearTimeout(this.graphTimer);
    window.clearTimeout(this.stateTimer);
    try {
      this.inboxWatcher?.close();
    } catch {
      // Watcher cleanup is best-effort during Obsidian shutdown.
    }
    try {
      jsonAtomic(this.statePath, {
        protocol: PROTOCOL,
        plugin: PLUGIN_ID,
        version: VERSION,
        vaultName: this.app.vault.getName(),
        heartbeatAt: new Date().toISOString(),
        reason: "unloaded",
        activeFile: this.activeMarkdownPath(),
        capabilities: [],
        lastVaultEvent: this.lastVaultEvent,
        lastCommand: this.lastCommand,
      });
    } catch {
      // Shutdown must never block Obsidian.
    }
  }
};
