/** Compare roots without assuming the browser and daemon use the same path syntax. */
export function normalizeVaultRoot(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return path;
  // A Windows drive root is not a drive-relative path.
  if (/^[A-Za-z]:$/.test(trimmed) && path.length > trimmed.length) return `${trimmed}/`;
  return trimmed;
}
