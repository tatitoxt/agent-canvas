import { useEffect, useState } from "react";
import { useBoard, type BoardState } from "../store/board";
import { onVaultResults } from "../store/vaultSearchResults";

const empty: BoardState["vaultHits"] = [];

export function useVaultSearch(input: string) {
  const dir = useBoard(s => s.vaultDir);
  const canvas = useBoard(s => s.canvasId);
  const ready = useBoard(s => s.connected && !s.snapshotPending);
  const query = input.trim();
  const key = ready && dir && query ? JSON.stringify([canvas, dir, query]) : "";
  const [result, setResult] = useState<{ key: string; hits: typeof empty; timedOut: boolean }>();
  useEffect(() => {
    setResult(undefined);
    if (!key) return;
    let timeout: number | undefined;
    const unsubscribe = onVaultResults(dir, query, hits => {
      window.clearTimeout(timeout);
      setResult({ key, hits, timedOut: false });
    });
    const timer = window.setTimeout(() => {
      const board = useBoard.getState();
      if (board.vaultDir !== dir || board.canvasId !== canvas) return;
      timeout = window.setTimeout(() => setResult({ key, hits: empty, timedOut: true }), 10000);
      board.vaultSearch(query);
    }, 250);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
    };
  }, [key, dir, query, canvas]);
  const current = result?.key === key ? result : undefined;
  return { hits: current?.hits ?? empty, pending: !!key && !current, timedOut: current?.timedOut };
}
