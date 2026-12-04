/** Launch credential handed to the web shell. Prefer `#token=` (the fragment
 * never enters HTTP requests, proxy logs or referrers); `?token=` remains
 * readable for one release so existing launch links keep working. */
export function bootstrapToken(): string {
  const embedded = import.meta.env.VITE_CANVAS_TOKEN as string | undefined;
  if (embedded) return embedded;
  const hash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
  return (
    new URLSearchParams(hash).get("token") ??
    new URLSearchParams(location.search).get("token") ??
    ""
  );
}
