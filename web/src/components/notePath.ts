/** Resolve a note target relative to its source, then avoid guessing between
 * duplicate basenames. Kept tiny because MdNode imports it on the base canvas. */
export type NotePathResolution =
  | { kind: "found"; path: string }
  | { kind: "missing" }
  | { kind: "ambiguous"; candidates: string[] };

const normalizePath = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
const noteKey = (path: string) => normalizePath(path).replace(/\.md$/i, "").toLowerCase();

/** Resolve an Obsidian note path without silently picking among duplicate basenames. */
export function resolveNotePath(entries: string[], name: string, sourcePath?: string): NotePathResolution {
  const target = normalizePath(name.trim());
  if (!target) return { kind: "missing" };

  const uniqueResult = (candidates: string[]): NotePathResolution => {
    const unique = [...new Set(candidates)];
    if (unique.length === 1) return { kind: "found", path: unique[0] };
    if (unique.length > 1) return { kind: "ambiguous", candidates: unique };
    return { kind: "missing" };
  };
  const candidatesAt = (path: string): NotePathResolution => {
    const key = noteKey(path);
    return uniqueResult(entries.filter((entry) => /\.md$/i.test(entry) && noteKey(entry) === key));
  };

  // Explicit paths take precedence. For a simple basename, Obsidian first
  // resolves alongside the source note, then at vault root.
  if (target.includes("/")) {
    const explicit = candidatesAt(target);
    if (explicit.kind !== "missing") return explicit;
  }
  if (sourcePath && !target.includes("/")) {
    const parent = normalizePath(sourcePath).split("/").slice(0, -1).join("/");
    if (parent) {
      const sibling = candidatesAt(`${parent}/${target}`);
      if (sibling.kind !== "missing") return sibling;
    }
  }
  const root = candidatesAt(target);
  if (root.kind !== "missing") return root;

  const basename = noteKey(target).split("/").at(-1)!;
  return uniqueResult(entries.filter((entry) =>
    /\.md$/i.test(entry) && noteKey(entry).split("/").at(-1) === basename,
  ));
}
