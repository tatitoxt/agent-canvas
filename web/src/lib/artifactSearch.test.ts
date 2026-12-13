import { expect, it } from "vitest";
import { searchLibrary } from "./artifactSearch";

const item = { title: "Report", text: "Release checklist", agent_name: "Builder", path: "docs/status.md",
  artifact_id: "one", board_id: "main", created_at: "2026-12-12", kind: "md" };
const note = { note_id: "a", text: "Release checklist", board_id: "main", col: "todo", pos: 1 };

it.each(["report", "  RELEASE ", "builder", "STATUS.md"])("finds %s across artifact fields", query => {
  expect(searchLibrary({ item }, {}, "main", query).list).toEqual([item]);
});

it("keeps notes on their own board and separates earlier artifacts", () => {
  const notes = { note, other: { ...note, board_id: "other", note_id: "b" } };
  const result = searchLibrary({ item }, notes, "other", "release");
  expect(result.list).toEqual([]);
  expect(result.boardNotes).toEqual([notes.other]);
  expect(result.earlier).toEqual([item]);
  expect(result.count).toBe(2);
  expect(searchLibrary({}, notes, "main", "  ").count).toBe(0);
});
