import { afterEach, describe, expect, it, vi } from "vitest";
import { DELEGATION_REQUEST_TTL_MS, PARALLEL_RETRY_HINT_TTL_MS, clearParallelRetryHint, forgetRememberedDexDispatch, interruptedDexDelegations, noteDexDispatchEvidence, rememberDelegationRequest, restoreRememberedDexDispatches, takeDelegationRequest, takeLegacyDelegationRequest, takeParallelRetryCommand } from "./delegationRequests";

describe("correlated delegation requests", () => {
  afterEach(() => vi.useRealTimers());

  it("takes only the matching request when names are identical", () => {
    const first = { from: "orch-a", name: "worker", position: { x: 10, y: 20 } };
    const second = { from: "orch-b", name: "worker", position: { x: 30, y: 40 } };
    rememberDelegationRequest("request-a", first);
    rememberDelegationRequest("request-b", second);

    expect(takeDelegationRequest("request-a")).toMatchObject(first);
    expect(takeDelegationRequest("request-a")).toBeUndefined();
    expect(takeDelegationRequest("request-b")).toMatchObject(second);
  });

  it("drops stale requests instead of applying their old canvas position", () => {
    vi.useFakeTimers();
    rememberDelegationRequest("request-old", { from: "orch", name: "worker", position: { x: 10, y: 20 } });
    vi.advanceTimersByTime(120_001);

    expect(takeDelegationRequest("request-old")).toBeUndefined();
  });

  it("matches a successful event from an older daemon by parent and child name", () => {
    const request = { from: "orch", name: "Worker-1", position: { x: 15, y: 25 } };
    rememberDelegationRequest("legacy-request", request);

    expect(takeLegacyDelegationRequest("orch", "worker-1")).toMatchObject(request);
    expect(takeDelegationRequest("legacy-request")).toBeUndefined();
  });

  it("leaves ambiguous same-name legacy replies unclaimed", () => {
    rememberDelegationRequest("legacy-a", { from: "orch", name: "worker", position: { x: 10, y: 20 } });
    rememberDelegationRequest("legacy-b", { from: "orch", name: "Worker", position: { x: 30, y: 40 } });

    expect(takeLegacyDelegationRequest("orch", "worker")).toBeUndefined();
    expect(takeDelegationRequest("legacy-a")).toMatchObject({ position: { x: 10, y: 20 } });
    expect(takeDelegationRequest("legacy-b")).toMatchObject({ position: { x: 30, y: 40 } });
  });

  it("leaves restored attempts for correlation by ID and scopes legacy replies to the active canvas", () => {
    const worker = { from: "orch", name: "worker" };
    rememberDelegationRequest("saved", { ...worker, purpose: "parallel", canvasId: "a" });
    takeDelegationRequest("saved");
    restoreRememberedDexDispatches("a");
    rememberDelegationRequest("live-a", { ...worker, canvasId: "a" });
    rememberDelegationRequest("live-b", { ...worker, canvasId: "b" });

    expect(takeLegacyDelegationRequest("orch", "worker", undefined, "b")?.requestId).toBe("live-b");
    expect(takeLegacyDelegationRequest("orch", "worker", undefined, "a")?.requestId).toBe("live-a");
    expect(takeLegacyDelegationRequest("orch", "worker", undefined, "a")).toBeUndefined();
    expect(takeDelegationRequest("saved")?.restoredFromStorage).toBe(true);
    forgetRememberedDexDispatch("a", "saved");
  });

  it("retains recorded evidence after placement expires and never downgrades it", () => {
    vi.useFakeTimers();
    const canvasId = "expired-placement-canvas";
    const requestId = "expired-placement";
    rememberDelegationRequest(requestId, {
      canvasId,
      from: "orch",
      name: "worker",
      purpose: "parallel",
      position: { x: 10, y: 20 },
      retryCommand: "parallel 1 codex sample",
    });
    interruptedDexDelegations(canvasId, "disconnect");
    expect(noteDexDispatchEvidence(canvasId, requestId, "orch", "recorded")).toBeDefined();
    expect(takeParallelRetryCommand(requestId)).toBeUndefined();

    vi.advanceTimersByTime(DELEGATION_REQUEST_TTL_MS + 1);
    const pending = interruptedDexDelegations(canvasId, "snapshot").find((row) => row.requestId === requestId);
    expect(pending).toMatchObject({ interruption: "recorded", restoredFromStorage: true });
    expect(pending?.position).toBeUndefined();
    expect(noteDexDispatchEvidence(canvasId, requestId, "orch", "unknown")).toBeUndefined();
    expect(takeLegacyDelegationRequest("orch", "worker", undefined, canvasId)).toBeUndefined();
    takeDelegationRequest(requestId);
    forgetRememberedDexDispatch(canvasId, requestId);
  });

  it("keeps parallel retry text after the short name reservation expires", () => {
    vi.useFakeTimers();
    rememberDelegationRequest("parallel-slow", {
      from: "orch",
      name: "codex-1",
      purpose: "parallel",
      retryCommand: "parallel 1 codex inspect release",
    });

    vi.advanceTimersByTime(120_001);

    expect(takeDelegationRequest("parallel-slow")).toBeUndefined();
    expect(takeParallelRetryCommand("parallel-slow")).toBe("parallel 1 codex inspect release");
    expect(takeParallelRetryCommand("parallel-slow")).toBeUndefined();
  });

  it("clears retry metadata as soon as the worker is accepted", () => {
    rememberDelegationRequest("parallel-accepted", {
      from: "orch",
      name: "codex-1",
      purpose: "parallel",
      retryCommand: "parallel 1 codex inspect release",
    });

    clearParallelRetryHint("parallel-accepted");

    expect(takeParallelRetryCommand("parallel-accepted")).toBeUndefined();
  });

  it("expires retry metadata after its independent retention window", () => {
    vi.useFakeTimers();
    rememberDelegationRequest("parallel-expired", {
      from: "orch",
      name: "codex-1",
      purpose: "parallel",
      retryCommand: "parallel 1 codex inspect release",
    });

    vi.advanceTimersByTime(PARALLEL_RETRY_HINT_TTL_MS + 1);

    expect(takeParallelRetryCommand("parallel-expired")).toBeUndefined();
  });
});
