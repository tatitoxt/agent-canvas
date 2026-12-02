type ResizeState = {
  cols: number;
  rows: number;
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
  pending?: { cols: number; rows: number };
};

/** Coalesce PTY resize bursts while keeping one remembered size per agent. */
export class PtyResizeCoalescer {
  private readonly states = new Map<string, ResizeState>();

  constructor(
    private readonly resize: (agentId: string, cols: number, rows: number) => void,
    private readonly intervalMs = 140,
    private readonly now: () => number = Date.now,
  ) {}

  schedule(agentId: string, cols: number, rows: number) {
    let state = this.states.get(agentId);
    if (!state) {
      state = { cols: -1, rows: -1, sentAt: 0 };
      this.states.set(agentId, state);
    }
    if (!state.pending && state.cols === cols && state.rows === rows) return;
    state.pending = { cols, rows };
    if (state.timer !== undefined) return;

    const flush = () => {
      const current = this.states.get(agentId);
      if (!current) return;
      current.timer = undefined;
      if (!current.pending) return;
      const { cols: nextCols, rows: nextRows } = current.pending;
      current.pending = undefined;
      if (current.cols === nextCols && current.rows === nextRows) return;
      current.cols = nextCols;
      current.rows = nextRows;
      current.sentAt = this.now();
      this.resize(agentId, nextCols, nextRows);
    };

    const wait = this.intervalMs - (this.now() - state.sentAt);
    if (wait <= 0) flush();
    else state.timer = setTimeout(flush, wait);
  }

  /** Keep queued work while another xterm mirror still owns this PTY. */
  release(agentId: string, hasMirrors: boolean) {
    if (hasMirrors) return;
    const state = this.states.get(agentId);
    if (state?.timer !== undefined) clearTimeout(state.timer);
    this.states.delete(agentId);
  }
}
