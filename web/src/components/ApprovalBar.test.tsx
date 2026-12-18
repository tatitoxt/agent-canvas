import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBoard } from "../store/board";
import { ApprovalBar } from "./ApprovalBar";

let host: HTMLDivElement;
let root: Root;

const originalActions = {
  approveInput: useBoard.getState().approveInput,
  approveAlways: useBoard.getState().approveAlways,
  denyInput: useBoard.getState().denyInput,
  decideAcpPermission: useBoard.getState().decideAcpPermission,
  openPanelNode: useBoard.getState().openPanelNode,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  useBoard.setState({
    approvals: {
      "agent-amp": "git push --force",
      "agent-zed": "rm -rf build",
    },
    approvalRequests: {},
    acpApprovals: {},
    acpPermissionRequests: {},
    agents: {
      "agent-zed": { id: "agent-zed", name: "zed", command: "bash", status: "working" },
      "agent-amp": { id: "agent-amp", name: "amp", command: "amp", status: "working" },
    },
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState({ approvals: {}, approvalRequests: {}, acpApprovals: {}, acpPermissionRequests: {}, agents: {}, ...originalActions });
  vi.unstubAllGlobals();
});

function button(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  expect(found).toBeTruthy();
  return found!;
}

it("renders the approval queue and navigates without losing the selected request", async () => {
  await act(async () => root.render(<ApprovalBar />));

  expect(host.textContent).toContain("2 approvals");
  expect(host.textContent).toContain("amp · 1/2");
  expect(host.textContent).toContain("git push --force");

  await act(async () => {
    (host.querySelector("button[aria-label='next approval']") as HTMLButtonElement).click();
  });
  expect(host.textContent).toContain("zed · 2/2");
  expect(host.textContent).toContain("rm -rf build");

  useBoard.setState({ approvals: { "agent-amp": "git push --force", "agent-zed": "rm -rf build" } });
  await act(async () => {});
  expect(host.textContent).toContain("zed · 2/2");
});


it("keeps the selected request when temporarily suspended", async () => {
  await act(async () => root.render(<ApprovalBar />));
  await act(async () => {
    (host.querySelector("button[aria-label='next approval']") as HTMLButtonElement).click();
  });
  expect(host.textContent).toContain("zed · 2/2");

  await act(async () => root.render(<ApprovalBar suspended />));
  const frame = host.querySelector("[data-testid='global-approval-bar-frame']") as HTMLElement;
  expect(frame.style.display).toBe("none");

  await act(async () => root.render(<ApprovalBar />));
  expect(frame.style.display).toBe("flex");
  expect(host.textContent).toContain("zed · 2/2");
  expect(host.textContent).toContain("rm -rf build");
});

it("expands long command previews for touch and keyboard users", async () => {
  await act(async () => root.render(<ApprovalBar />));
  const command = [...host.querySelectorAll("button")].find((candidate) => candidate.getAttribute("aria-expanded") === "false") as HTMLButtonElement;
  expect(command).toBeTruthy();
  expect(command.style.whiteSpace).toBe("nowrap");

  await act(async () => { command.click(); });
  expect(command.getAttribute("aria-expanded")).toBe("true");
  expect(command.style.whiteSpace).toBe("pre-wrap");
});

it("sends allow immediately but requires a second step for always", async () => {
  const approveInput = vi.fn(async () => true);
  const approveAlways = vi.fn(async () => true);
  useBoard.setState({ approveInput, approveAlways });
  await act(async () => root.render(<ApprovalBar />));

  await act(async () => { button("allow").click(); });
  expect(approveInput).toHaveBeenCalledWith("agent-amp");
  expect(approveAlways).not.toHaveBeenCalled();

  await act(async () => { button("always").click(); });
  expect(host.textContent).toContain("auto for amp?");
  expect(approveAlways).not.toHaveBeenCalled();

  await act(async () => { button("enable auto").click(); });
  expect(approveAlways).toHaveBeenCalledWith("agent-amp");
});

it("denies the selected request and opens the full inbox queue", async () => {
  const denyInput = vi.fn(async () => true);
  const openPanelNode = vi.fn();
  useBoard.setState({ denyInput, openPanelNode });
  await act(async () => root.render(<ApprovalBar />));

  await act(async () => {
    (host.querySelector("button[aria-label='next approval']") as HTMLButtonElement).click();
  });
  await act(async () => { button("deny").click(); });
  expect(denyInput).toHaveBeenCalledWith("agent-zed");

  await act(async () => {
    (host.querySelector("button[aria-label='open Inbox approval queue']") as HTMLButtonElement).click();
  });
  expect(openPanelNode).toHaveBeenCalledWith("inbox");
});


it("uses exact provider option identities for structured ACP permissions", async () => {
  const decideAcpPermission = vi.fn(async () => true);
  useBoard.setState({
    approvals: { "agent-amp": "ACP permission: Run destructive cleanup" },
    acpApprovals: {
      "agent-amp": [{
        agent_id: "agent-amp",
        permission_id: 41,
        session_id: "session-1",
        tool_call_id: "tool-1",
        title: "Run destructive cleanup",
        detail: "input: {\"command\":\"rm -rf build-cache\"}",
        options: [
          { option_id: "fixture-allow-once", name: "Allow once", kind: "allow_once" },
          { option_id: "fixture-allow-always", name: "Always allow", kind: "allow_always" },
          { option_id: "fixture-reject-once", name: "Reject once", kind: "reject_once" },
        ],
      }],
    },
    decideAcpPermission,
  });
  await act(async () => root.render(<ApprovalBar />));

  expect(host.textContent).toContain("Run destructive cleanup");
  expect(host.textContent).not.toContain("rm -rf build-cache");
  await act(async () => {
    ([...host.querySelectorAll("button")].find((candidate) => candidate.getAttribute("aria-expanded") === "false") as HTMLButtonElement).click();
  });
  expect(host.textContent).toContain("rm -rf build-cache");

  await act(async () => { button("Reject once").click(); });
  expect(decideAcpPermission).toHaveBeenCalledWith("agent-amp", 41, "fixture-reject-once", "reject_once");

  await act(async () => { button("Always allow").click(); });
  expect(decideAcpPermission).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("allow always “Always allow” for amp?");
  await act(async () => { button("allow always").click(); });
  expect(decideAcpPermission).toHaveBeenLastCalledWith("agent-amp", 41, "fixture-allow-always", "allow_always");
});

it("disappears when no approvals are pending", async () => {
  useBoard.setState({ approvals: {} });
  await act(async () => root.render(<ApprovalBar />));
  expect(host.textContent).toBe("");
});
