import { create } from "zustand";

// Only in this window. Unsent prompts must never enter board snapshots or disk.
const useDrafts = create(() => new Map<string, string>());

export function draftKey(canvas: string | null, agentId: string) {
  return JSON.stringify([canvas, agentId]);
}

export function useThreadDraft(canvas: string | null, agentId: string) {
  const key = draftKey(canvas, agentId);
  const text = useDrafts(state => state.get(key) ?? "");
  function update(value: string) {
    useDrafts.setState(state => {
      const next = new Map(state);
      next.delete(key);
      if (value) next.set(key, value);
      return next;
    }, true);
  }
  return [text, update] as const;
}
