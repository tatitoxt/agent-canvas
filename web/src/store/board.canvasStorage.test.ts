import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

class MockWS {
  static instances: MockWS[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockWS.CONNECTING;
  binaryType = "";
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private listeners: Record<string, Array<() => void>> = {};

  constructor(_url: string) {
    MockWS.instances.push(this);
  }
  send(_data: unknown) {}
  addEventListener(type: string, callback: () => void) {
    (this.listeners[type] ??= []).push(callback);
  }
  removeEventListener() {}
  open() {
    this.readyState = MockWS.OPEN;
    this.onopen?.();
    this.listeners.open?.forEach((callback) => callback());
  }
  control(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const snapshot = (canvasId: string) => ({
  type: "snapshot",
  canvas_id: canvasId,
  features: [],
  boards: [{ board_id: "main", name: "Main" }],
  agents: [],
  delegations: [],
  workspaces: [],
  layout: {},
  approvals: {},
  automations: [],
  accounts: [],
  notes: [],
  artifacts: [],
  loops: [],
  repo_url: null,
  cli_identities: {},
});

describe("canvas storage migration fallback", () => {
  beforeEach(() => {
    localStorage.clear();
    MockWS.instances = [];
    useBoard.setState({ connected: false, canvasId: null, panelNodes: {}, activeBoard: "main" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("keeps legacy layout visible on its claiming canvas when quota blocks migration", async () => {
    const legacyPanels = {
      main: { "panel-inbox": { panel: "inbox", x: 120, y: 80, w: 480, h: 320 } },
    };
    localStorage.setItem("cv-panelnodes", JSON.stringify(legacyPanels));
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "cv-panelnodes:canvas-a") throw new DOMException("quota exceeded", "QuotaExceededError");
      originalSetItem.call(this, key, value);
    });
    vi.stubGlobal("WebSocket", MockWS);

    useBoard.getState().connect("test-token");
    const socket = MockWS.instances[0];
    socket.open();
    await flush();
    socket.control(snapshot("canvas-a"));
    await flush();

    expect(useBoard.getState().panelNodes.main["panel-inbox"].x).toBe(120);
    expect(localStorage.getItem("cv-panelnodes")).toBe(JSON.stringify(legacyPanels));
    expect(localStorage.getItem("cv-panelnodes:canvas-a")).toBeNull();

    socket.control(snapshot("canvas-b"));
    await flush();
    expect(useBoard.getState().panelNodes).toEqual({});

    socket.control(snapshot("canvas-a"));
    await flush();
    expect(useBoard.getState().panelNodes.main["panel-inbox"].x).toBe(120);
  });
});
