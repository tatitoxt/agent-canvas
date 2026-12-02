import { beforeEach, describe, expect, it, vi } from "vitest";

type Sent = { cmd: string; agent_id?: string };
const sent: Sent[] = [];
const lastHandlers: { onControl?: (msg: unknown) => void }[] = [];

vi.mock("../daemon/client", async (orig) => {
  const mod = await orig<typeof import("../daemon/client")>();
  class FakeClient {
    constructor(
      public token: string,
      public handlers: { onControl: (msg: unknown) => void },
    ) {
      lastHandlers.push(handlers);
    }
    whenOpen() {
      return Promise.resolve();
    }
    isClosed() {
      return false;
    }
    respawnAgent(agentId: string) {
      sent.push({ cmd: "respawn_agent", agent_id: agentId });
    }
    vaultDiscover() {}
    view() {}
    resize() {
      return true;
    }
  }
  return { ...mod, CanvasClient: FakeClient };
});

vi.mock("../daemon/tauriClient", async (orig) => {
  const mod = await orig<typeof import("../daemon/tauriClient")>();
  return { ...mod, isTauri: () => false };
});

import { useBoard } from "./board";

const exitedAgent = {
  id: "a-dead",
  name: "dead-agent",
  command: "codex",
  permission: "supervised",
  status: "exited" as const,
  board_id: "main",
  restored: true,
  resumable: true,
};

const reset = () => {
  sent.length = 0;
  lastHandlers.length = 0;
  useBoard.setState({ agents: {}, notices: [], connected: false });
};

describe("durable sessions — respawn", () => {
  beforeEach(reset);

  it("snapshot maps resumable onto live agents", async () => {
    useBoard.getState().connect("test-token");
    await Promise.resolve();
    const handlers = lastHandlers[0];
    handlers.onControl!({
      type: "snapshot",
      boards: [],
      agents: [
        {
          agent_id: "a-dead",
          name: "dead-agent",
          command: "codex",
          worktree: ".canvas-worktrees/a-dead",
          status: "exited",
          permission: "supervised",
          workspace_id: null,
          board_id: "main",
          resumable: true,
        },
      ],
      delegations: [],
      workspaces: [],
      layout: {},
      approvals: [],
      automations: [],
      accounts: [],
      artifacts: [],
      notes: [],
    });
    const a = useBoard.getState().agents["a-dead"];
    expect(a.resumable).toBe(true);
    expect(a.status).toBe("exited");
    expect(a.restored).toBe(true);
  });

  it("respawn sends respawn_agent for an exited resumable agent", async () => {
    useBoard.getState().connect("test-token");
    await Promise.resolve();
    useBoard.setState({ agents: { "a-dead": exitedAgent } });
    useBoard.getState().respawn("a-dead");
    expect(sent).toEqual([{ cmd: "respawn_agent", agent_id: "a-dead" }]);
  });

  it("respawn refuses a still-running agent", async () => {
    useBoard.getState().connect("test-token");
    await Promise.resolve();
    useBoard.setState({
      agents: { "a-live": { ...exitedAgent, id: "a-live", status: "working" } },
    });
    useBoard.getState().respawn("a-live");
    expect(sent).toEqual([]);
    const last = useBoard.getState().notices.at(-1);
    expect(last?.text ?? JSON.stringify(last)).toContain("still running");
  });
});
