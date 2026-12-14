import type { ServerMsg } from "../daemon/client";

type SearchReply = Extract<ServerMsg, { type: "vault_hits" }>;
const listeners = new Set<(reply: SearchReply) => void>();

// Route replies to mounted consumers only. Do not retain vault excerpts in a cache.
export function onVaultResults(dir: string, query: string, receive: (hits: SearchReply["hits"]) => void) {
  const listener = (reply: SearchReply) => {
    if (reply.dir === dir && reply.query === query) receive(reply.hits);
  };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function dispatchVaultResults(reply: SearchReply) {
  listeners.forEach(listener => listener(reply));
}
