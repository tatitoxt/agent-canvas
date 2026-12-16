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
    agents: {
      "agent-zed": { id: "agent-zed", name: "zed", command: "bash", status: "working" },
      "agent-amp": { id: "agent-amp", name: "amp", command: "amp", status: "working" },
    },
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useBoard.setState({ approvals: {}, approvalRequests: {}, agents: {}, ...originalActions });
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

it("disappears when no approvals are pending", async () => {
  useBoard.setState({ approvals: {} });
  await act(async () => root.render(<ApprovalBar />));
  expect(host.textContent).toBe("");
});
