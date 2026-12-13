/** Keep counters inside their own control. Never resize a hit target when a
 * number changes. The tooltip and accessible label retain the exact value. */
export function ChromeCount({ count, label, tone = "neutral", inline = false }: {
  count: number; label: string; tone?: "neutral" | "attention" | "live"; inline?: boolean;
}) {
  if (count <= 0) return null;
  return <span className={"cv-chrome-count" + (inline ? " is-inline" : "")}
    data-tone={tone} title={label} aria-label={label}>{!inline && count > 9 ? "9+" : count > 99 ? "99+" : count}</span>;
}
