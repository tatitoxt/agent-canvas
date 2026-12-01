/** Normalize separators and trailing slashes without changing path casing. */
export function normalizeVaultRoot(path: string): string {
  const slashPath = path.replace(/\\/g, "/");
  const trimmed = slashPath.replace(/\/+$/, "");
  if (!trimmed) return "/";
  if (/^[A-Za-z]:$/.test(trimmed) && slashPath.length > trimmed.length) return `${trimmed}/`;
  return trimmed;
}
