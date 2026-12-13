import type { BoardState } from "../store/board";

export function searchLibrary(artifacts: BoardState["artifacts"], notes: BoardState["notes"], board: string, query: string) {
  const term = query.trim().toLowerCase();
  const matches = (text?: string | null) => text?.toLowerCase().includes(term);
  const list: BoardState["artifacts"][string][] = [];
  const earlier: typeof list = [];
  const sorted = Object.values(artifacts)
    .filter(a => !term || matches(a.title) || matches(a.agent_name) || matches(a.path) || matches(a.text))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const item of sorted) (item.board_id === board ? list : earlier).push(item);
  const boardNotes = term ? Object.values(notes)
    .filter(n => n.board_id === board && matches(n.text))
    .sort((a, b) => a.pos - b.pos) : [];
  return { list, earlier, boardNotes, count: sorted.length + boardNotes.length };
}
