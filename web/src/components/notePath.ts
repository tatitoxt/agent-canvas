/** Resolve a [[wikilink]] name to a vault entry — Obsidian matches by
 * filename anywhere in the vault. Kept in its own tiny module: MdNode needs
 * it on the base canvas, while the full note renderer lazy-loads. */
export function resolveNotePath(entries: string[], name: string): string | null {
  const markdownPath = `${name}.md`;
  if (entries.includes(name)) return name;
  if (entries.includes(markdownPath)) return markdownPath;
  return entries.find((entry) => entry.endsWith(`/${name}`) || entry.endsWith(`/${markdownPath}`)) ?? null;
}

/** Markdown links ending in `.md` are vault-internal only when they do not
 * carry a URI scheme or protocol-relative host. Without this check a public
 * README link such as https://example.org/README.md#setup is swallowed by the
 * vault opener instead of opening externally. */
export function isExternalMarkdownHref(href: string): boolean {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href.trim());
}

function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function normalizeVaultSegments(parts: string[]): string[] | null {
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out;
}

function exactEntry(entries: string[], path: string): string | null {
  if (entries.includes(path)) return path;
  const lower = path.toLowerCase();
  return entries.find((entry) => entry.toLowerCase() === lower) ?? null;
}

/** Resolve an internal Markdown `[note](path.md)` target. Obsidian commonly
 * writes these relative to the source note, but users also paste vault-root
 * and shortest-path links. Try the precise relative/root forms first and only
 * then fall back to the wiki-style basename lookup that older Canvas builds
 * used. The result is always one of the indexed vault entries, never a raw
 * path that could traverse outside the vault. */
export function resolveMarkdownNotePath(entries: string[], href: string, sourcePath?: string): string | null {
  const clean = decodedPath(href.split("#")[0].split("?")[0].trim().replace(/\\/g, "/"));
  if (!clean || isExternalMarkdownHref(clean)) return null;
  const withoutExtension = clean.replace(/\.md$/i, "");
  const candidates = vaultPathCandidates(withoutExtension, sourcePath);
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    const hit = exactEntry(entries, `${candidate}.md`) ?? exactEntry(entries, candidate);
    if (hit) return hit;
  }
  return resolveNotePath(entries, withoutExtension.replace(/^\/+/, ""));
}

function vaultPathCandidates(path: string, sourcePath?: string): string[] {
  const rawParts = path.split("/");
  const rootParts = normalizeVaultSegments(rawParts);
  const candidates: string[] = [];
  if (!path.startsWith("/") && sourcePath) {
    const sourceDir = sourcePath.split("/").slice(0, -1);
    const relativeParts = normalizeVaultSegments([...sourceDir, ...rawParts]);
    if (relativeParts?.length) candidates.push(relativeParts.join("/"));
  }
  if (rootParts?.length) candidates.push(rootParts.join("/"));
  return [...new Set(candidates)];
}

/** Resolve any vault file referenced by Markdown image/embed syntax. Unlike
 * note links, attachments keep their extension, but they use the same
 * source-relative, vault-root and shortest-path resolution order. */
export function resolveVaultFilePath(entries: string[], href: string, sourcePath?: string): string | null {
  const clean = decodedPath(href.split("#")[0].split("?")[0].trim().replace(/\\/g, "/"));
  if (!clean || isExternalMarkdownHref(clean)) return null;
  const candidates = vaultPathCandidates(clean.replace(/^\/+/, ""), sourcePath);
  if (candidates.length === 0) return null;
  for (const candidate of candidates) {
    const hit = exactEntry(entries, candidate);
    if (hit) return hit;
  }
  for (const candidate of candidates) {
    const lower = `/${candidate.toLowerCase()}`;
    const hit = entries.find((entry) => entry.toLowerCase().endsWith(lower));
    if (hit) return hit;
  }
  return null;
}
