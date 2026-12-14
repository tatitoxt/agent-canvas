import { useState } from "react";

function shortName(ref: string) {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

export function TaskBranchPicker({ refs, value, change, refresh }: {
  refs: string[];
  value: string;
  change: (ref: string) => void;
  refresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const matching = refs.filter(ref => shortName(ref).toLowerCase().includes(query.trim().toLowerCase()));
  function choose(ref: string) {
    change(ref);
    setOpen(false);
  }
  return <div className="cv-task-branch" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === "Escape") setOpen(false);
  }}>
    <button aria-label="Base branch" title={value || "Create from current HEAD"} aria-expanded={open}
      onClick={() => { setQuery(""); setOpen(!open); }}>
      from {shortName(value) || "HEAD"} ▾
    </button>
    {open && <div onMouseDown={event => {
      // WebKit can blur the search field before the option click fires.
      if ((event.target as HTMLElement).closest("button")) event.preventDefault();
    }} className="cv-task-refs nowheel" role="group" aria-label="Choose base branch">
      <div>
        <input autoFocus aria-label="Search branches" placeholder="Search branches…" value={query}
          onChange={e => setQuery(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && matching.length === 1) choose(matching[0]);
          }} />
        <button aria-label="Refresh branches" onClick={refresh}>↻</button>
      </div>
      {!query && <button aria-pressed={!value} onClick={() => choose("")}>HEAD<small>Current</small></button>}
      {matching.slice(0, 100).map(ref => <button key={ref} title={ref} aria-pressed={ref === value} onClick={() => choose(ref)}>
        <span>{shortName(ref)}</span><small>{ref.startsWith("refs/remotes/") ? "Remote" : "Local"}</small>
      </button>)}
      {!!query && !matching.length && <span>No matching branches</span>}
      {matching.length > 100 && <span>Refine your search to see more</span>}
    </div>}
  </div>;
}
