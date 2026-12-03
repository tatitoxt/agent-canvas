import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DelegationPanel } from "./DelegationPanel";
import { useBoard } from "../store/board";

describe("DelegationPanel replay", () => {
  const initial = useBoard.getInitialState();
  let host: HTMLDivElement | undefined;
  let root: ReturnType<typeof createRoot> | undefined;

  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));

  afterEach(() => {
    if (root) act(() => root?.unmount());
    host?.remove();
    root = undefined;
    host = undefined;
    useBoard.setState(initial);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("preserves an unreachable worker and disables replay", () => {
    const delegate = vi.fn(() => true);
    const send = useBoard.getInitialState().sendInput;
    useBoard.setState({ agents: { child: { id: "child", name: "Worker", status: "working", runtime_connection: "unavailable" } }, edges: { edge: { id: "edge", from: "parent", to: "child", task: "Keep task", state: "failed" } }, delegate });
    host = document.createElement("div");
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));
    const replay = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("replay this delegation"))!;
    expect(replay.disabled).toBe(true);
    expect(host.textContent).toContain("Worker connection unavailable in this window");
    expect(host.textContent).toContain("session record and ticket are preserved");
    act(() => replay.click());
    expect(delegate).not.toHaveBeenCalled();
    expect(send("child", new TextEncoder().encode("message"))).toBe(false);
    expect(useBoard.getState().agents.child.status).toBe("working");
    expect(useBoard.getState().edges.edge.task).toBe("Keep task");
  });

  it("replays the original task to its parent board with a result prompt", () => {
    const delegate = vi.fn((..._args: unknown[]) => true);
    const notify = vi.fn();
    useBoard.setState({
      activeBoard: "other-board",
      agents: {
        child: { id: "child", name: "Codex worker", command: "codex", status: "exited", board_id: "research" },
      },
      orchestrators: { parent: { name: "Dex", board: "research", wired: [] } },
      edges: {
        edge: { id: "edge", from: "parent", to: "child", task: "Review the findings", state: "failed" },
      },
      delegate, notify,
    } as never);

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));
    const replay = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("replay this delegation"));
    expect(replay).toBeTruthy();
    act(() => replay?.click());
    expect((replay as HTMLButtonElement).disabled).toBe(true);
    act(() => replay?.click());

    expect(delegate).toHaveBeenCalledTimes(1);
    const call = delegate.mock.calls[0] as unknown[];
    expect(call[0]).toBe("parent");
    expect(call[3]).toBe("Review the findings");
    expect(call[6]).toBe("research");
    expect(call[7]).toBeTruthy();
    expect(call[1]).toMatch(/^Codex worker-retry-[a-z0-9]+-[a-z0-9]{3}$/);
    expect(call[8]).toContain("CANVAS_RESULT:");
    expect(call[8]).toContain("Review the findings");
    expect(call[9]).toBe("replay");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("waiting for daemon confirmation"));
  });

  it("unlocks a replay only after a correlated daemon rejection", () => {
    const delegate = vi.fn((..._args: unknown[]) => true);
    useBoard.setState({
      agents: { child: { id: "child", name: "Codex worker", command: "codex", status: "exited", board_id: "research" } },
      edges: { edge: { id: "edge", from: "parent", to: "child", task: "Review the findings", state: "failed" } },
      delegate,
    } as never);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));
    const replay = () => [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("replay"))!;
    act(() => replay().click());
    const requestId = (delegate.mock.calls[0] as unknown[])[7] as string;

    act(() => useBoard.setState({ delegationFailures: { [requestId]: "worker command was unavailable" } }));

    expect(host.textContent).toContain("Replay failed to start: worker command was unavailable");
    expect(replay().disabled).toBe(false);
    expect(useBoard.getState().delegationFailures).toEqual({});
  });

  it("requires an explicit second confirmation before retrying an uncertain replay", () => {
    vi.useFakeTimers();
    const delegate = vi.fn((..._args: unknown[]) => true);
    useBoard.setState({
      agents: { child: { id: "child", name: "Codex worker", command: "codex", status: "exited", board_id: "research" } },
      edges: { edge: { id: "edge", from: "parent", to: "child", task: "Review the findings", state: "failed" } },
      delegate,
    } as never);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));
    const replay = () => [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("replay"))!;
    act(() => replay().click());
    act(() => { vi.advanceTimersByTime(15_000); });
    expect(replay().textContent).toContain("outcome unknown");
    expect(replay().disabled).toBe(false);
    act(() => replay().click());
    expect(replay().textContent).toContain("confirm replay");
    expect(delegate).toHaveBeenCalledOnce();
    act(() => replay().click());
    expect(delegate).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("opens the exited worker’s terminal and confirms a replay after uncertain input delivery", () => {
    const delegate = vi.fn(() => true);
    const openAgent = vi.fn();
    const edge = {
      id: "edge", from: "parent", to: "child", task: "Review the findings",
      state: "failed", failure_reason: "input_delivery_unconfirmed",
    } as const;
    useBoard.setState({
      canvasId: "delivery",
      agents: { child: { id: "child", name: "Codex worker", command: "codex", status: "exited" } },
      edges: { edge },
      delegate,
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={openAgent} />));
    const replay = () => [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("replay"))!;
    expect(host.textContent).toContain("The task may have reached the worker");
    act(() => host?.querySelector<HTMLButtonElement>('[aria-label="Open Codex worker terminal"]')?.click());
    expect(openAgent).toHaveBeenCalledExactlyOnceWith("child", "Codex worker");
    act(() => replay().click());
    expect(replay().textContent).toBe("confirm replay after reviewing work");
    expect(delegate).not.toHaveBeenCalled();
    act(() => replay().click());
    expect(delegate).toHaveBeenCalledOnce();
  });

  it("clears the uncertain state if the delayed delegation edge arrives", () => {
    vi.useFakeTimers();
    const delegate = vi.fn((..._args: unknown[]) => true);
    const initialEdge = { id: "edge", from: "parent", to: "child", task: "Review the findings", state: "failed" };
    useBoard.setState({
      agents: { child: { id: "child", name: "Codex worker", command: "codex", status: "exited", board_id: "research" } },
      edges: { edge: initialEdge },
      delegate,
    } as never);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));
    const replay = () => [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("replay"))!;
    act(() => replay().click());
    act(() => { vi.advanceTimersByTime(15_000); });
    expect(replay().textContent).toContain("outcome unknown");
    const retryName = (delegate.mock.calls[0] as unknown[])[1] as string;
    act(() => useBoard.setState((state) => ({
      agents: {
        ...state.agents,
        retry: { id: "retry", name: retryName, command: "codex", status: "exited", board_id: "research" },
      },
      edges: {
        ...state.edges,
        "retry-edge": { id: "retry-edge", from: "parent", to: "retry", task: "Review the findings", state: "returned" },
      },
    }) as never));
    expect(replay().textContent).toContain("replay this delegation");
    vi.useRealTimers();
  });

  it("tells the user when the replay request cannot be sent", () => {
    const delegate = vi.fn((..._args: unknown[]) => false);
    const notify = vi.fn();
    useBoard.setState({
      agents: { child: { id: "child", name: "Codex worker", command: "codex", status: "exited", board_id: "research" } },
      edges: { edge: { id: "edge", from: "parent", to: "child", task: "Review the findings", state: "failed" } },
      delegate, notify,
    } as never);

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));
    const replay = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("replay this delegation"));
    act(() => replay?.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    expect(delegate).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("replay was not sent"));
  });

  it.each([
    ["delegated", "In progress", "Waiting for the worker to return a result.", undefined],
    ["returned", "Result received", "The worker completed this task and returned its result below.", ""],
    ["failed", "Failed", "CANVAS_RESULT", undefined],
  ] as const)("announces the %s state and its useful next context", (state, label, detail, result) => {
    useBoard.setState({
      agents: {
        child: { id: "child", name: "Codex worker", command: "codex", status: state === "delegated" ? "working" : "exited", board_id: "research" },
      },
      edges: {
        edge: { id: "edge", from: "parent", to: "child", task: "Review the findings", state, result },
      },
    } as never);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(<DelegationPanel edgeId="edge" onClose={() => {}} onOpenAgent={() => {}} />));

    const status = host.querySelector<HTMLElement>('[role="status"][aria-label^="Delegation status:"]');
    expect(status?.getAttribute("aria-label")).toBe(`Delegation status: ${state}`);
    expect(status?.textContent).toContain(label);
    expect(host.textContent).toContain(detail);
    if (result === "") expect(host.textContent).toContain("Result");
  });
});
