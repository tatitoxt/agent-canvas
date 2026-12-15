import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blankLedger } from "../store/board-persist";
import { useBoard } from "../store/board";
import { AgentCliSettings } from "./AgentCliSettings";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useBoard.setState({
    activeBoard: "main",
    agents: {
      "agent-claude-live": {
        id: "agent-claude-live",
        name: "claude-live",
        command: "claude --model opus",
        status: "working",
      },
      "agent-claude-exited": {
        id: "agent-claude-exited",
        name: "claude-exited",
        command: "claude",
        status: "exited",
      },
      "agent-codex-live": {
        id: "agent-codex-live",
        name: "codex-live",
        command: "codex",
        status: "idle",
      },
    },
    accounts: {
      "acct-work": { account_id: "acct-work", cli: "claude", label: "work" },
    },
    cliIdentities: {
      claude: { account: "operator@example.com", model: "opus", source: "/home/me/.claude.json" },
    },
    sessionUse: {
      "claude|default": 1024,
      "claude|acct:work": 1024 * 1024,
    },
    acctLedger: {
      ...blankLedger(),
      bytes: {
        "claude|default": 2048,
        "claude|acct:work": 2 * 1024 * 1024,
      },
    },
    workspaces: {
      "workspace-repo": {
        id: "workspace-repo",
        name: "Repo",
        repo: "/repo",
        board_id: "main",
        agent_chain: ["codex", "claude"],
      },
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState({ agents: {}, accounts: {}, cliIdentities: {}, sessionUse: {}, workspaces: {}, acctLedger: blankLedger() });
  vi.unstubAllGlobals();
});

function buttonByLabel(label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll("button")].find((candidate) => candidate.getAttribute("aria-label") === label);
}

it("reports honest CLI diagnostics, inventory and metered output", async () => {
  await act(async () => root.render(<AgentCliSettings />));

  expect(host.textContent).toContain("2active agents");
  expect(host.textContent).toContain("◆ Claude Code");
  expect(host.textContent).toContain("operator@example.com");
  expect(host.textContent).toContain("default model: opus · quota unknown");
  expect(host.textContent).toContain("1 active");
  expect(host.textContent).toContain("1 exited · 1 named");
  expect(host.textContent).toContain("2.0 MB week");
  expect(host.textContent).toContain("1.0 MB session");
  expect(host.textContent).toContain("account unknown");
});

it("groups package-runner launches with their provider diagnostics", async () => {
  useBoard.setState({
    agents: {
      "agent-wrapped-claude": {
        id: "agent-wrapped-claude",
        name: "wrapped-claude",
        command: "npx --yes claude@latest --model opus",
        status: "working",
      },
    },
  });
  await act(async () => root.render(<AgentCliSettings />));

  const claudeRow = [...host.querySelectorAll(".settings-cli-row")].find((row) => row.textContent?.includes("◆ Claude Code"));
  expect(claudeRow?.textContent).toContain("1 active");
  expect(claudeRow?.textContent).toContain("operator@example.com");
  expect(host.textContent).not.toContain("npx");
});

it("keeps usage-only CLI diagnostics after its agents are cleared", async () => {
  useBoard.setState({
    agents: {},
    sessionUse: { "customcli|default": 512 },
    acctLedger: { ...blankLedger(), bytes: { "customcli|default": 2048 } },
  });
  await act(async () => root.render(<AgentCliSettings />));

  expect(host.textContent).toContain("customcli");
  expect(host.textContent).toContain("2 KB week");
  expect(host.textContent).toContain("512 B session");
});

it("reorders, removes and resets workspace fallback chains", async () => {
  await act(async () => root.render(<AgentCliSettings />));

  expect(host.textContent).toContain("1. codex");
  await act(async () => {
    buttonByLabel("Move claude earlier in Repo fallback chain")!.click();
  });
  expect(useBoard.getState().workspaces["workspace-repo"].agent_chain).toEqual(["claude", "codex"]);
  expect(host.textContent).toContain("1. claude");

  await act(async () => {
    buttonByLabel("Remove codex from Repo fallback chain")!.click();
  });
  expect(useBoard.getState().workspaces["workspace-repo"].agent_chain).toEqual(["claude"]);

  await act(async () => {
    buttonByLabel("Use automatic fallback chain for Repo")!.click();
  });
  expect(useBoard.getState().workspaces["workspace-repo"].agent_chain).toEqual([]);
  expect(host.textContent).toContain("automatic detection");
});
