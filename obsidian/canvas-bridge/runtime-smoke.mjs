import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = Module.createRequire(import.meta.url);
const pluginPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "main.js");

global.window = {
  setTimeout: (...args) => setTimeout(...args).unref(),
  clearTimeout,
  setInterval: (...args) => setInterval(...args).unref(),
  clearInterval,
};

class PluginBase {
  constructor(app) {
    this.app = app;
  }
  registerEvent() {}
  registerInterval() {}
}
class Notice {
  constructor(message) {
    this.message = message;
  }
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "obsidian") {
    return {
      Plugin: PluginBase,
      Notice,
      normalizePath: (value) => value.replace(/\\/g, "/").replace(/\/+/g, "/"),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const BridgePlugin = require(pluginPath);
const vault = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-bridge-runtime-"));

function markdownFile(notePath) {
  return { path: notePath, extension: "md" };
}

const created = [];
let active = null;
const leaf = {
  openFile: async (file) => {
    active = file;
  },
};
const app = {
  vault: {
    configDir: ".obsidian",
    adapter: { getBasePath: () => vault },
    getName: () => "Runtime Smoke",
    on: () => {},
    create: async (notePath, text) => {
      created.push(notePath);
      const absolute = path.join(vault, notePath);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, text);
      return markdownFile(notePath);
    },
    getAbstractFileByPath: (notePath) => fs.existsSync(path.join(vault, notePath)) ? markdownFile(notePath) : null,
    createFolder: async (folder) => fs.mkdirSync(path.join(vault, folder), { recursive: true }),
  },
  workspace: {
    on: () => {},
    getActiveFile: () => active,
    getLeaf: () => leaf,
    setActiveLeaf: () => {},
  },
  metadataCache: {
    resolvedLinks: { "A.md": { "B.md": 2 } },
    unresolvedLinks: { "A.md": { "Missing.md": 1 } },
    on: () => {},
  },
};

try {
  const plugin = new BridgePlugin(app, {});
  plugin.loadData = async () => [];
  plugin.saveData = async (value) => {
    plugin.savedProcessed = value;
  };
  await plugin.onload();
  await plugin.writeGraph();

  const bridge = path.join(vault, ".obsidian", "plugins", "canvas-bridge");
  const state = JSON.parse(fs.readFileSync(path.join(bridge, "bridge-state.json"), "utf8"));
  assert.equal(state.vaultName, "Runtime Smoke");
  assert.ok(state.capabilities.includes("open_note"));

  const graph = JSON.parse(fs.readFileSync(path.join(bridge, "bridge-graph.json"), "utf8"));
  assert.equal(graph.resolvedLinks["A.md"]["B.md"], 2);
  assert.equal(graph.unresolvedLinks["A.md"]["Missing.md"], 1);

  fs.writeFileSync(path.join(vault, "A.md"), "# A\n");
  fs.writeFileSync(
    path.join(bridge, "inbox", "open.json"),
    JSON.stringify({ protocol: 1, id: "open", type: "open_note", path: "A.md" }),
  );
  await plugin.processInbox();
  const openAck = JSON.parse(fs.readFileSync(path.join(bridge, "outbox", "open.json"), "utf8"));
  assert.equal(openAck.ok, true);
  assert.equal(openAck.result.opened, "A.md");
  assert.equal(active.path, "A.md");

  fs.writeFileSync(
    path.join(bridge, "inbox", "escape.json"),
    JSON.stringify({ protocol: 1, id: "escape", type: "open_note", path: "../outside.md" }),
  );
  await plugin.processInbox();
  const escapeAck = JSON.parse(fs.readFileSync(path.join(bridge, "outbox", "escape.json"), "utf8"));
  assert.equal(escapeAck.ok, false);

  fs.writeFileSync(
    path.join(bridge, "inbox", "create.json"),
    JSON.stringify({ protocol: 1, id: "create", type: "create_or_open_note", path: "folder/New Note.md" }),
  );
  await plugin.processInbox();
  assert.ok(created.includes("folder/New Note.md"));

  fs.writeFileSync(
    path.join(bridge, "inbox", "sync.json"),
    JSON.stringify({ protocol: 1, id: "sync", type: "sync_now", path: null, create: false }),
  );
  await plugin.processInbox();
  const syncAck = JSON.parse(fs.readFileSync(path.join(bridge, "outbox", "sync.json"), "utf8"));
  assert.equal(syncAck.ok, true);
  assert.equal(syncAck.type, "sync_now");
  assert.equal(syncAck.result.synced, true);

  const second = new BridgePlugin(app, {});
  second.loadData = async () => [];
  second.saveData = async () => {};
  await second.onload();
  fs.writeFileSync(
    path.join(bridge, "inbox", "race.json"),
    JSON.stringify({ protocol: 1, id: "race", type: "create_or_open_note", path: "Race.md" }),
  );
  await Promise.all([plugin.processInbox(), second.processInbox()]);
  assert.equal(created.filter((notePath) => notePath === "Race.md").length, 1);
  second.onunload();

  plugin.recordVaultEvent("rename", { path: "Folder" }, "Old Folder");
  assert.equal(plugin.lastVaultEvent.kind, "rename");
  assert.equal(plugin.lastVaultEvent.path, "Folder");
  plugin.recordVaultEvent("modify", { path: "image.png", extension: "png" });
  assert.equal(plugin.lastVaultEvent.path, "Folder");

  plugin.onunload();
  const unloaded = JSON.parse(fs.readFileSync(path.join(bridge, "bridge-state.json"), "utf8"));
  assert.equal(unloaded.reason, "unloaded");
  console.log("Canvas Bridge runtime smoke passed");
} finally {
  fs.rmSync(vault, { recursive: true, force: true });
}
