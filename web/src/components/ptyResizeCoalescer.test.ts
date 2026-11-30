import { afterEach, describe, expect, it, vi } from "vitest";
import { PtyResizeCoalescer } from "./ptyResizeCoalescer";

describe("PtyResizeCoalescer", () => {
  afterEach(() => vi.useRealTimers());

  it("cancels a trailing resize when the final mirror releases the PTY", () => {
    vi.useFakeTimers();
    const resize = vi.fn();
    const coalescer = new PtyResizeCoalescer(resize);

    coalescer.schedule("agent-1", 80, 24);
    coalescer.schedule("agent-1", 100, 30);
    expect(resize).toHaveBeenCalledTimes(1);

    coalescer.release("agent-1", false);
    vi.advanceTimersByTime(500);

    expect(resize).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a queued resize while another mirror still owns the PTY", () => {
    vi.useFakeTimers();
    const resize = vi.fn();
    const coalescer = new PtyResizeCoalescer(resize);

    coalescer.schedule("agent-1", 80, 24);
    coalescer.schedule("agent-1", 100, 30);
    coalescer.release("agent-1", true);
    vi.advanceTimersByTime(140);

    expect(resize).toHaveBeenNthCalledWith(2, "agent-1", 100, 30);
  });
});
