import { describe, expect, it, vi } from "vitest";
import { registerLiveAgentCloseGuard, type CloseRequest } from "./liveAgentCloseGuard";

function setup(statuses: string[], confirmed: boolean) {
  let onClose: ((event: CloseRequest) => void | Promise<void>) | undefined;
  const preventDefault = vi.fn();
  const confirmClose = vi.fn(async () => confirmed);
  const close = vi.fn(async () => {});
  const unlisten = vi.fn();
  const ready = registerLiveAgentCloseGuard({
    subscribe: async (handler) => { onClose = handler; return unlisten; },
    getAgentStatuses: () => statuses,
    confirmClose,
    close,
  });
  return { ready, fire: async () => onClose?.({ preventDefault }), preventDefault, confirmClose, close, unlisten };
}

describe("registerLiveAgentCloseGuard", () => {
  it("does not prompt when there are no live agents", async () => {
    const state = setup(["exited"], true);
    await state.ready;
    await state.fire();
    expect(state.preventDefault).not.toHaveBeenCalled();
    expect(state.confirmClose).not.toHaveBeenCalled();
    expect(state.close).not.toHaveBeenCalled();
  });

  it("keeps the app open when the user cancels", async () => {
    const state = setup(["working", "waiting", "exited"], false);
    await state.ready;
    await state.fire();
    expect(state.preventDefault).toHaveBeenCalledOnce();
    expect(state.confirmClose).toHaveBeenCalledWith(2);
    expect(state.close).not.toHaveBeenCalled();
  });

  it("closes after confirmation without blocking the second close event", async () => {
    const state = setup(["working"], true);
    await state.ready;
    await state.fire();
    await state.fire();
    expect(state.confirmClose).toHaveBeenCalledOnce();
    expect(state.close).toHaveBeenCalledOnce();
    expect(state.preventDefault).toHaveBeenCalledOnce();
  });
});
