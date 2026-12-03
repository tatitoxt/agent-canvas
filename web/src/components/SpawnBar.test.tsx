import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBoard } from "../store/board";
import { SpawnBar } from "./SpawnBar";

vi.mock("../board/nodes", () => ({ cliMeta: () => ({ color: "#fff" }) }));

const initial = useBoard.getInitialState();
class MockWS {
  static instances: MockWS[] = [];
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 0;
  sent: unknown[] = [];
  binaryType = "";
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private listeners: Record<string, Array<() => void>> = {};
  constructor(public url: string) { MockWS.instances.push(this); }
  send(data: unknown) { this.sent.push(data); }
  addEventListener(type: string, cb: () => void) { (this.listeners[type] ??= []).push(cb); }
  removeEventListener() {}
  open() { this.readyState = 1; this.onopen?.(); (this.listeners.open ?? []).forEach((cb) => cb()); }
  close() { this.readyState = 3; this.onclose?.(); }
  control(msg: object) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  commands() { return this.sent.map((raw) => JSON.parse(String(raw))); }
}
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const spawn = vi.fn((_name: string, _command: string, _workspaceId?: string, _permission?: string, _accountId?: string, _initialInput?: string, _boardId?: string, _displayTask?: string) => true);

beforeEach(() => {
  MockWS.instances[MockWS.instances.length - 1]?.close();
  MockWS.instances = [];
  spawn.mockReset().mockImplementation(() => true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useBoard.setState({ connected: true, spawn, spawnOpen: true, workspaces: {}, agents: {}, positions: {}, panelNodes: { main: {} }, termNodes: { main: {} }, viewportRect: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<SpawnBar />));
});

afterEach(() => {
  MockWS.instances[MockWS.instances.length - 1]?.close();
  act(() => root.unmount());
  host.remove();
  spawn.mockClear();
  useBoard.setState(initial, true);
  vi.unstubAllGlobals();
});

function clickButton(text: string) {
  const button = [...host.querySelectorAll("button")].find((candidate) => candidate.title.includes(text) || candidate.textContent?.includes(text));
  if (!button) throw new Error(`button not found: ${text}`);
  act(() => button.click());
}

function fillTask(text: string) {
  const input = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task brief"]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
  act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
}

it("passes a task brief as the initial input for one agent", () => {
  fillTask("Fix the reconnect bug");
  clickButton("+ spawn");
  expect(spawn).toHaveBeenCalledWith("claude", "claude", undefined, "supervised", undefined, "Fix the reconnect bug", "main", "Fix the reconnect bug");
});

it("shows detected CLI executables without assuming the user is signed in", () => {
  act(() => useBoard.setState({ detectedClis: ["codex", "claude"], fallbackClis: ["claude", "codex", "gemini"] }));
  const availability = host.querySelector('[aria-label="CLI availability"]')?.textContent;
  expect(availability).toContain("Canvas found codex, claude");
  expect(availability).toContain("may still need sign-in");
  expect(availability).toContain("Not detected: gemini");
});

it("preselects the CLI the daemon found instead of an unavailable default", () => {
  act(() => useBoard.setState({ detectedClis: ["codex"], fallbackClis: ["claude", "codex"] }));
  expect(host.querySelector('button[title="Codex — selected"]')?.getAttribute("aria-pressed")).toBe("true");
  clickButton("+ spawn");
  expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual(["codex", "codex"]);
});

it("keeps an explicit CLI selection and explains if it is not detected", () => {
  clickButton("Gemini CLI");
  act(() => useBoard.setState({ detectedClis: ["codex"], fallbackClis: ["claude", "codex", "gemini"] }));
  expect(host.querySelector('button[title="Gemini CLI — selected"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("gemini was not detected");
  clickButton("+ spawn");
  expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual(["gemini", "gemini"]);
});

it("asks for a choice when no supported agent CLI was detected", () => {
  act(() => useBoard.setState({ detectedClis: [], fallbackClis: ["claude", "codex"] }));
  expect(host.querySelector('[aria-label="CLI availability"]')?.textContent).toContain("choose Custom and enter its full executable path");
  const launch = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("+ spawn"))!;
  expect(launch.disabled).toBe(true);
  clickButton("Terminal");
  expect(launch.disabled).toBe(false);
  act(() => launch.click());
  expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual(["bash", "bash"]);
});

it("does not claim CLI availability when connected to an older daemon", () => {
  act(() => useBoard.setState({ detectedClis: null, fallbackClis: null }));
  expect(host.querySelector('[aria-label="CLI availability"]')).toBeNull();
});

it("uses Git availability from the snapshot and clears it on a legacy snapshot", async () => {
  vi.stubGlobal("WebSocket", MockWS);
  act(() => useBoard.getState().connect("git-availability-test"));
  const socket = MockWS.instances.at(-1)!;
  await act(async () => {
    socket.open();
    await Promise.resolve();
  });

  const snapshot = { type: "snapshot", canvas_id: "git-availability", agents: [], layout: {} };
  act(() => socket.control({ ...snapshot, git_availability: "mac_developer_tools_missing" }));
  expect(host.querySelector('[aria-label="Git availability"]')?.textContent).toContain("xcode-select --install");
  const launch = [...host.querySelectorAll("button")].find((button) => button.textContent === "+ spawn")!;
  expect(launch.disabled).toBe(true);
  act(() => launch.click());
  expect(spawn).not.toHaveBeenCalled();

  act(() => socket.control({ ...snapshot, git_availability: "available" }));
  expect(host.querySelector('[aria-label="Git availability"]')).toBeNull();
  expect(launch.disabled).toBe(false);

  act(() => socket.control({ ...snapshot, git_availability: "missing" }));
  expect(host.querySelector('[aria-label="Git availability"]')?.textContent).toContain("Install Git");
  expect(host.querySelector('[aria-label="Git availability"]')?.textContent).not.toContain("xcode-select");
  expect(launch.disabled).toBe(true);

  act(() => socket.control(snapshot));
  expect(useBoard.getState().gitAvailability).toBeNull();
  expect(host.querySelector('[aria-label="Git availability"]')).toBeNull();
  expect(launch.disabled).toBe(false);
});

it("keeps both retry controls disabled while Git is unavailable", () => {
  spawn.mockReturnValue(false);
  fillTask("Preserve the pending task");
  clickButton("+ spawn");
  expect(spawn).toHaveBeenCalledTimes(1);
  act(() => useBoard.setState({
    gitAvailability: "missing",
    failedSpawns: [{
      requestId: "retry-missing-git",
      name: "claude",
      command: "claude",
      permission: "supervised",
      boardId: "main",
      message: "worktree unavailable",
    }],
  }));
  const buttons = [...host.querySelectorAll("button")];
  for (const label of ["retry 1 failed worker", "retry"]) {
    const retry = buttons.find((button) => button.textContent === label)!;
    expect(retry.disabled).toBe(true);
    act(() => retry.click());
  }
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task brief"]')?.value).toBe("Preserve the pending task");
});

it("keeps the task brief open when the daemon rejects the spawn", () => {
  spawn.mockReturnValue(false);
  fillTask("Recover the disconnected task");
  clickButton("+ spawn");
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task brief"]')?.value).toBe("Recover the disconnected task");
  expect(host.textContent).toContain("Spawn an agent");
});

it("sends the same brief with worker context to every parallel agent", () => {
  fillTask("Review the vault race");
  clickButton("spawn 3 workers");
  clickButton("spawn ×3");
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(spawn.mock.calls.map((call) => call[5])).toEqual([
    expect.stringContaining("Task:\nReview the vault race"),
    expect.stringContaining("Task:\nReview the vault race"),
    expect.stringContaining("Task:\nReview the vault race"),
  ]);
  expect(spawn.mock.calls.map((call) => call[5]?.match(/worker (\d) of 3/)?.[1])).toEqual(["1", "2", "3"]);
});

it("retries only the parallel workers whose spawn request was rejected", () => {
  spawn.mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(true);
  fillTask("Review the vault race");
  clickButton("spawn 3 workers");
  clickButton("spawn ×3");
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(host.textContent).toContain("1 worker still need to start");
  act(() => useBoard.setState({ activeBoard: "research" }));
  clickButton("retry 1 failed worker");
  expect(spawn).toHaveBeenCalledTimes(4);
  expect(spawn.mock.calls[3]).toEqual([
    "claude-p2",
    "claude",
    undefined,
    "supervised",
    undefined,
    expect.stringContaining("Task:\nReview the vault race"),
    "main",
    "Review the vault race",
  ]);
  expect(spawn.mock.calls.slice(0, 3).map((call) => call[6])).toEqual(["main", "main", "main"]);
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task brief"]')).toBeNull();
});

it("keeps an asynchronously rejected task visible and prevents duplicate retries while awaiting its ACK", () => {
  const failed = {
    requestId: "failed-1",
    name: "claude",
    command: "claude",
    permission: "supervised",
    boardId: "main",
    initialInput: "Recover the saved task",
    displayTask: "Recover the saved task",
    message: "daemon rejected the spawn",
  };
  act(() => useBoard.setState({ failedSpawns: [failed] }));
  expect(host.textContent).toContain("Recover the saved task");
  clickButton("retry");
  expect(spawn).toHaveBeenCalledWith(
    "claude",
    "claude",
    undefined,
    "supervised",
    undefined,
    "Recover the saved task",
    "main",
    "Recover the saved task",
    expect.stringMatching(/^spawn-/),
  );
  expect(useBoard.getState().failedSpawns).toEqual([
    expect.objectContaining({ requestId: "failed-1", retryRequestId: expect.stringMatching(/^spawn-/) }),
  ]);
  const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "checking…");
  expect(retry?.disabled).toBe(true);
});

it("makes an asynchronously rejected retry available again with the original task", async () => {
  vi.stubGlobal("WebSocket", MockWS);
  useBoard.setState({
    spawn: initial.spawn,
    connected: false,
    canvasId: "spawn-retry-rejection",
    failedSpawns: [{
      requestId: "failed-original",
      name: "claude",
      command: "claude --model sonnet",
      workspaceId: "workspace-a",
      permission: "supervised",
      accountId: "account-a",
      boardId: "main",
      initialInput: "Recover the task and preserve its context",
      displayTask: "Recover the task and preserve its context",
      message: "initial daemon rejection",
    }],
  });
  await act(async () => {
    useBoard.getState().connect("spawn-retry-test");
    const socket = MockWS.instances.at(-1)!;
    socket.open();
    socket.control({ type: "snapshot", canvas_id: "spawn-retry-rejection", agents: [], layout: {} });
    await Promise.resolve();
  });
  const socket = MockWS.instances.at(-1)!;

  clickButton("retry");
  const command = socket.commands().find((entry) => entry.cmd === "spawn_agent");
  expect(command).toMatchObject({
    command: "claude --model sonnet",
    workspace_id: "workspace-a",
    permission: "supervised",
    account_id: "account-a",
    initial_input: "Recover the task and preserve its context",
    board_id: "main",
  });
  expect(command.request_id).toMatch(/^spawn-/);
  expect(useBoard.getState().failedSpawns[0].retryRequestId).toBe(command.request_id);

  act(() => socket.control({
    type: "spawn_rejected",
    request_id: command.request_id,
    name: "claude",
    message: "worktree is unavailable",
  }));

  expect(useBoard.getState().failedSpawns).toEqual([
    expect.objectContaining({
      requestId: "failed-original",
      retryRequestId: undefined,
      command: "claude --model sonnet",
      workspaceId: "workspace-a",
      accountId: "account-a",
      initialInput: "Recover the task and preserve its context",
      message: "worktree is unavailable",
    }),
  ]);
  expect(host.textContent).toContain("Recover the task and preserve its context");
  expect(host.textContent).toContain("worktree is unavailable");
  const retry = [...host.querySelectorAll("button")].find((button) => button.textContent?.toLowerCase().includes("retry"));
  expect(retry?.disabled).toBe(false);
});
