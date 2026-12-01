import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberDelegationRequest, takeDelegationRequest, takeLegacyDelegationRequest } from "./delegationRequests";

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
});
