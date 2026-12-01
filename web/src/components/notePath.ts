/** Resolve a note target relative to its source, then avoid guessing between
 * duplicate basenames. Kept tiny because MdNode imports it on the base canvas. */
export type NotePathResolution =
  | { kind: "found"; path: string }
  | { kind: "missing" }
  | { kind: "ambiguous"; candidates: string[] };

const normalizePath = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
const noteKey = (path: string) => normalizePath(path).replace(/\.md$/i, "").toLowerCase();
export const isAttachmentTarget = (path: string) => /\.(?:pdf|png|jpe?g|gif|webp|svg|ico|canvas|excalidraw|drawio|mp[34]|wav|zip|csv|docx?|xlsx?|pptx?|mov|webm)$/i.test(path);
const sourceRelativePath = (sourcePath: string, target: string): string | null => {
  const parts = normalizePath(sourcePath).split("/").filter(Boolean);
  parts.pop();
  for (const segment of normalizePath(target).split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/") || null;
};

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

  const hasDotSegments = target.split("/").some((segment) => segment === "." || segment === "..");
  if (sourcePath) {
    const relative = sourceRelativePath(sourcePath, target);
    if (relative) {
      const relativeMatch = candidatesAt(relative);
      if (relativeMatch.kind !== "missing") return relativeMatch;
    }
  }
  // Dot segments are always interpreted from the source note. If they leave
  // the vault root, or no relative target exists, do not fall back to a
  // same-basename note elsewhere in the vault.
  if (hasDotSegments) return { kind: "missing" };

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

/** Markdown links are file-relative paths, so never fall back to a note with
 * the same basename elsewhere in the vault. */
export function resolveMarkdownPath(entries: string[], name: string, sourcePath?: string): NotePathResolution {
  const rawTarget = name.trim().split("#")[0];
  const rooted = rawTarget.startsWith("/") || rawTarget.startsWith("\\");
  const target = normalizePath(rawTarget);
  if (!target) return { kind: "missing" };
  const relative = !rooted && sourcePath ? sourceRelativePath(sourcePath, target) : target;
  if (!relative) return { kind: "missing" };
  const matches = entries.filter((entry) => /\.md$/i.test(entry) && noteKey(entry) === noteKey(relative));
  const unique = [...new Set(matches)];
  if (unique.length === 1) return { kind: "found", path: unique[0] };
  if (unique.length > 1) return { kind: "ambiguous", candidates: unique };
  return { kind: "missing" };
}
