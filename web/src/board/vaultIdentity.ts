/** Normalize trailing separators without changing native path semantics. */
export function normalizeVaultRoot(path: string): string {
  // On POSIX, backslash is a valid filename character. Treat it as a separator
  // only when this app is running on Windows.
  const nativePath = /^win/i.test(navigator.platform) ? path.replace(/\\/g, "/") : path;
  const trimmed = nativePath.replace(/\/+$/, "");
  if (!trimmed) return "/";
  if (/^[A-Za-z]:$/.test(trimmed) && nativePath.length > trimmed.length) return `${trimmed}/`;
  return trimmed;
}
