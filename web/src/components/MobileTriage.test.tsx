import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SnapshotPlanTask } from "../daemon/client";
import { useBoard } from "../store/board";

const planTasks = vi.hoisted(() => vi.fn(async () => ({ task: null, tasks: [], artifacts: [], events: [] })));
vi.mock("../store/board-connect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/board-connect")>();
  return {
    ...actual,
    getDaemonClient: () => ({ planTasks }),
  };
});

import { MobileTriage } from "./MobileTriage";

let host: HTMLDivElement;
let root: Root;
const original = {
  connect: useBoard.getState().connect,
  approveInput: useBoard.getState().approveInput,
  approveAlways: useBoard.getState().approveAlways,
  denyInput: useBoard.getState().denyInput,
  notify: useBoard.getState().notify,
};

function planTask(overrides: Partial<SnapshotPlanTask> = {}): SnapshotPlanTask {
  return {
    id: 7,
    board_id: "main",
    title: "Choose auth strategy",
    brief: "",
    state: "doing",
    autonomy: "review",
    priority: 5,
    pending_question: "Use cookies or bearer tokens?",
    created_by: "agent",
    created_at: "2026-12-17 00:00:00",
    updated_at: "2026-12-17 00:00:00",
    depends_on: [],
    blocked_by: [],
    ready: false,
    artifact_ids: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  planTasks.mockClear();
  useBoard.setState({
    connect: vi.fn(),
    connected: true,
    snapshotPending: false,
    botAccess: true,
    approvals: { "agent-zed": "rm -rf build" },
    approvalRequests: {},
    agents: { "agent-zed": { id: "agent-zed", name: "zed", command: "bash", status: "working" } },
    attention: {},
    planTasks: { 7: planTask() },
    boards: { main: "Main" },
    notify: vi.fn(),
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState({
    connect: original.connect,
    approveInput: original.approveInput,
    approveAlways: original.approveAlways,
    denyInput: original.denyInput,
    notify: original.notify,
    approvals: {},
    approvalRequests: {},
    agents: {},
    attention: {},
    planTasks: {},
  });
  vi.unstubAllGlobals();
});

function button(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  expect(found, `button ${text}`).toBeTruthy();
  return found!;
}

it("shows approvals and plan questions in one lightweight queue", async () => {
  await act(async () => root.render(<MobileTriage />));
  expect(host.textContent).toContain("2 decisions waiting");
  expect(host.textContent).toContain("Command approvals");
  expect(host.textContent).toContain("rm -rf build");
  expect(host.textContent).toContain("Plan questions");
  expect(host.textContent).toContain("Use cookies or bearer tokens?");
});

it("sends allow only after the explicit mobile action", async () => {
  const approveInput = vi.fn(async () => true);
  useBoard.setState({ approveInput });
  await act(async () => root.render(<MobileTriage />));
  expect(approveInput).not.toHaveBeenCalled();
  await act(async () => { button("allow").click(); });
  expect(approveInput).toHaveBeenCalledWith("agent-zed");
});

it("answers with the exact pending question as the concurrency guard", async () => {
  await act(async () => root.render(<MobileTriage />));
  const textarea = host.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(textarea, "Use bearer tokens.");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { button("send answer").click(); });
  expect(planTasks).toHaveBeenCalledWith({
    op: "answer",
    task_id: 7,
    answer: "Use bearer tokens.",
    expected_question: "Use cookies or bearer tokens?",
  });
});

it("keeps watch tokens read-only", async () => {
  useBoard.setState({ botAccess: false });
  await act(async () => root.render(<MobileTriage />));
  expect(host.textContent).toContain("Watch access is live but read-only");
  expect(host.querySelector("textarea")).toBeNull();
  expect([...host.querySelectorAll("button")].some((candidate) => candidate.textContent === "allow")).toBe(false);
});
