import { Fragment, useEffect, useMemo, useState } from "react";
import { diffSummary, parseUnifiedDiff, type DiffFile, type DiffHunk } from "../lib/unifiedDiff";
import { inlineReviewTarget, type InlineReviewTarget } from "../lib/reviewContext";

const mono: React.CSSProperties = {
  fontFamily: "var(--cv-mono, ui-monospace, monospace)",
  fontSize: "var(--cv-text-xxs)",
};

const lineColor = {
  add: "var(--cv-done)",
  del: "var(--cv-blocked)",
  context: "var(--cv-ink-dim)",
} as const;

const lineBackground = {
  add: "rgba(86, 190, 128, 0.075)",
  del: "rgba(229, 72, 77, 0.075)",
  context: "transparent",
} as const;

function statusLabel(file: DiffFile): string {
  if (file.status === "added") return "new";
  if (file.status === "deleted") return "deleted";
  if (file.status === "renamed") return "renamed";
  return "modified";
}

function FileDiff({ file, defaultOpen, onAddToChat, onComment, commentScope }: { file: DiffFile; defaultOpen: boolean; onAddToChat?: (file: DiffFile, hunk?: DiffHunk) => void; onComment?: (target: InlineReviewTarget, body: string) => void; commentScope?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  const [composer, setComposer] = useState<{ hunkIndex: number; lineIndex: number; target: InlineReviewTarget; draft: string } | null>(null);
  useEffect(() => {
    setComposer(null);
  }, [commentScope]);
  return (
    <section
      style={{
        border: "1px solid var(--cv-glass-edge)",
        borderRadius: 10,
        background: "rgba(255,255,255,0.025)",
        overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", background: "rgba(255,255,255,0.025)" }}>
        <button
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: 8,
            border: "none",
            background: "transparent",
            color: "var(--cv-ink)",
            padding: "7px 4px 7px 9px",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span style={{ color: "var(--cv-ink-faint)", fontSize: "var(--cv-text-xxs)", flex: "none" }}>{open ? "▾" : "▸"}</span>
          <span style={{ ...mono, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={file.path}>
            {file.path}
          </span>
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 8, paddingRight: 8, flex: "none" }}>
          <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", flex: "none" }}>{statusLabel(file)}</span>
          <span style={{ ...mono, color: "var(--cv-done)", flex: "none" }}>+{file.additions}</span>
          <span style={{ ...mono, color: "var(--cv-blocked)", flex: "none" }}>-{file.deletions}</span>
          {onAddToChat && (
            <button
              className="cv-mini-btn"
              title={`send ${file.path} as review context`}
              onClick={() => onAddToChat(file)}
            >
              add file
            </button>
          )}
        </div>
      </div>
      {open && (
        <div style={{ borderTop: "1px solid var(--cv-glass-edge)" }}>
          {file.hunks.length === 0 && (
            <div style={{ padding: "9px 10px", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
              {file.meta.length > 0 ? file.meta.join(" · ") : "metadata-only change"}
            </div>
          )}
          {file.hunks.map((hunk, hunkIndex) => (
            <div key={`${hunk.header}-${hunkIndex}`} style={{ overflowX: "auto" }}>
              <div
                style={{
                  ...mono,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "5px 9px",
                  color: "var(--cv-ink-faint)",
                  background: "rgba(255,255,255,0.025)",
                  borderTop: hunkIndex > 0 ? "1px solid var(--cv-glass-edge)" : "none",
                }}
              >
                <span style={{ flex: 1, minWidth: 0, whiteSpace: "pre" }}>{hunk.header}</span>
                {onAddToChat && (
                  <button
                    className="cv-mini-btn"
                    title={`send this hunk of ${file.path} as review context`}
                    onClick={() => onAddToChat(file, hunk)}
                  >
                    add hunk
                  </button>
                )}
              </div>
              <div style={{ minWidth: "max-content", paddingBottom: 3 }}>
                {hunk.lines.map((line, index) => {
                  const target = onComment ? inlineReviewTarget(file, hunk, line) : null;
                  const lineNumber = line.newLine ?? line.oldLine;
                  const composerOpen = composer?.hunkIndex === hunkIndex && composer.lineIndex === index;
                  const submitComment = () => {
                    const body = composer?.draft.trim();
                    if (!composer?.target || !body) return;
                    onComment?.(composer.target, body);
                    setComposer(null);
                  };
                  return (
                    <Fragment key={index}>
                      <div
                        className="cv-diff-line"
                        style={{
                          ...mono,
                          display: "grid",
                          gridTemplateColumns: "18px 34px minmax(0, max-content)",
                          gap: 6,
                          padding: "0 9px 0 0",
                          lineHeight: 1.55,
                          color: lineColor[line.kind],
                          background: lineBackground[line.kind],
                        }}
                      >
                        <span style={{ textAlign: "center", opacity: 0.9 }}>{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
                        {target ? (
                          <button
                            type="button"
                            className="cv-diff-line-anchor"
                            title={`comment on line ${lineNumber} of ${file.path}`}
                            aria-label={`comment on line ${lineNumber} of ${file.path}`}
                            onClick={() => setComposer(composerOpen ? null : { hunkIndex, lineIndex: index, target, draft: "" })}
                          >
                            {lineNumber}
                          </button>
                        ) : (
                          <span style={{ textAlign: "right", color: "var(--cv-ink-faint)", opacity: 0.8 }}>{lineNumber ?? ""}</span>
                        )}
                        <span style={{ whiteSpace: "pre" }}>{line.text || " "}</span>
                      </div>
                      {composerOpen && (
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "4px 9px 6px 58px",
                            background: lineBackground[line.kind],
                            borderTop: "1px solid color-mix(in srgb, var(--cv-glass-edge) 55%, transparent)",
                          }}
                        >
                          <input
                            autoFocus
                            value={composer.draft}
                            placeholder={`comment on ${file.path}:${lineNumber}`}
                            aria-label={`comment on ${file.path}:${lineNumber}`}
                            onChange={(event) => setComposer({ hunkIndex, lineIndex: index, target: composer.target, draft: event.target.value })}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                submitComment();
                              } else if (event.key === "Escape") {
                                event.preventDefault();
                                setComposer(null);
                              }
                            }}
                            style={{
                              flex: "0 1 420px",
                              minWidth: 180,
                              border: "1px solid var(--cv-glass-edge)",
                              borderRadius: 7,
                              background: "rgba(0,0,0,0.24)",
                              color: "var(--cv-ink)",
                              padding: "5px 8px",
                              fontSize: "var(--cv-text-xxs)",
                              outline: "none",
                            }}
                          />
                          <button type="button" className="cv-mini-btn" style={{ flex: "none", whiteSpace: "nowrap" }} disabled={!composer.draft.trim()} onClick={submitComment}>
                            queue comment
                          </button>
                          <button type="button" className="cv-mini-btn" onClick={() => setComposer(null)}>
                            cancel
                          </button>
                        </div>
                      )}
                    </Fragment>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** File-centric unified diff viewer shared by Review and delegation detail.
 * Keeps the transport simple (one unified diff string) while making the
 * output reviewable as files, hunks and added/deleted lines. */
export function DiffView({ diff, emptyLabel = "clean tree", onAddToChat, onComment, commentScope }: { diff?: string | null; emptyLabel?: string; onAddToChat?: (file: DiffFile, hunk?: DiffHunk) => void; onComment?: (target: InlineReviewTarget, body: string) => void; commentScope?: string }) {
  const parsed = useMemo(() => parseUnifiedDiff(diff ?? ""), [diff]);
  if (diff == null) {
    return <div style={{ padding: 18, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>loading diff…</div>;
  }
  if (!diff.trim() || parsed.files.length === 0) {
    return <div style={{ padding: 18, fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>{emptyLabel}</div>;
  }
  const summary = diffSummary(parsed.files);
  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, height: "100%" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "7px 2px 8px",
          fontSize: "var(--cv-text-xxs)",
          color: "var(--cv-ink-faint)",
          flex: "none",
        }}
      >
        <span>{summary.files} {summary.files === 1 ? "file" : "files"}</span>
        <span style={{ color: "var(--cv-done)", fontFamily: "var(--cv-mono, ui-monospace, monospace)" }}>+{summary.additions}</span>
        <span style={{ color: "var(--cv-blocked)", fontFamily: "var(--cv-mono, ui-monospace, monospace)" }}>-{summary.deletions}</span>
        {onComment && <span style={{ marginLeft: parsed.truncated ? 0 : "auto" }}>click a line number to comment</span>}
        {parsed.truncated && <span style={{ marginLeft: "auto", color: "var(--cv-waiting)" }}>diff truncated by transport cap</span>}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 7, paddingBottom: 4 }}>
        {parsed.files.map((file, index) => (
          <FileDiff key={`${file.path}-${index}`} file={file} defaultOpen={index === 0 || parsed.files.length <= 3} onAddToChat={onAddToChat} onComment={onComment} commentScope={commentScope} />
        ))}
      </div>
    </div>
  );
}
