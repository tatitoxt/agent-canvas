/** Return matching vault paths in Obsidian-style source-relative order. */
export function notePathCandidates(entries: string[], name: string, source?: string): string[] {
  const clean = name.trim().split("#", 1)[0].trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean) return [];
  const target = /\.md$/i.test(clean) ? clean : `${clean}.md`;
  const normalize = (value: string) => {
    const parts: string[] = [];
    for (const part of value.replace(/\\/g, "/").split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) return null;
        parts.pop();
      } else parts.push(part);
    }
    return parts.join("/").toLowerCase();
  };
  const find = (path: string) => {
    const key = normalize(path);
    return key ? entries.find((entry) => normalize(entry) === key) ?? null : null;
  };

  if (clean.includes("/")) {
    const rootMatch = find(target);
    if (rootMatch) return [rootMatch];
    const parent = source?.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
    const localMatch = parent ? find(`${parent}/${target}`) : null;
    return localMatch ? [localMatch] : [];
  }

  const parent = source?.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  if (parent) {
    const localMatch = find(`${parent}/${target}`);
    if (localMatch) return [localMatch];
  }
  const basename = normalize(target)?.split("/").pop();
  if (!basename) return [];
  return entries.filter((entry) => normalize(entry)?.split("/").pop() === basename);
}

/** Resolve only when a wikilink has one unambiguous target. */
export function resolveNotePath(entries: string[], name: string, source?: string): string | null {
  const candidates = notePathCandidates(entries, name, source);
  return candidates.length === 1 ? candidates[0] : null;
}
