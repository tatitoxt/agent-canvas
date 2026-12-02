/** Resolve a [[wikilink]] name to a vault entry — Obsidian matches by
 * filename anywhere in the vault. Kept in its own tiny module: MdNode needs
 * it on the base canvas, while the full note renderer lazy-loads. */
export function resolveNotePath(entries: string[], name: string): string | null {
  const markdownPath = `${name}.md`;
  if (entries.includes(name)) return name;
  if (entries.includes(markdownPath)) return markdownPath;
  return entries.find((entry) => entry.endsWith(`/${name}`) || entry.endsWith(`/${markdownPath}`)) ?? null;
}
