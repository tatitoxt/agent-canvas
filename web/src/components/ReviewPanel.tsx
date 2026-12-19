import { useCallback, useEffect, useMemo, useState } from "react";
import { orderedAgents, useBoard } from "../store/board";
import { panelRoot } from "./panelChrome";
import { EmptyState } from "./EmptyState";
import { usePanelActions } from "./panelCtx";
import { DiffView } from "./DiffView";
import { ConversationForkDialog } from "./ConversationForkDialog";
import { DeliveryConfirmDialog } from "./DeliveryConfirmDialog";
import {
  buildReviewPrompt,
  inlineCommentLine,
  isInlineCommentCurrent,
  prepareInlineCommentsPrompt,
  type InlineReviewComment,
  type InlineReviewTarget,
} from "../lib/reviewContext";
import { isChatAgentCommand } from "../agentChoices";
import type { DiffFile, DiffHunk } from "../lib/unifiedDiff";
import { conflictCountByAgent, detectWorktreeConflicts } from "../lib/conflictRadar";
import { deliveryBytes, excerptDeliveryPayload, notifyDeliveryReceipt } from "../lib/delivery";

const mono: React.CSSProperties = {
  fontFamily: "var(--cv-mono, ui-monospace, monospace)",
  fontSize: "var(--cv-text-xxs)",
};

function nextCommentId() {
  return globalThis.crypto?.randomUUID?.() ?? `comment-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const NO_COMMENTS: InlineReviewComment[] = [];

type DiffDelivery = {
  prompt: string;
  filePath: string;
  scope: "file" | "hunk";
  hunkHeader?: string;
  recipientId: string;
  recipientName: string;
  recipientDetail: string;
};

/** Review panel — one worktree at a time, with the agent's uncommitted output
 * rendered as files and hunks instead of a raw wall of diff text. */
export function ReviewPanel() {
  const agents = useBoard((s) => s.agents);
  const activeBoard = useBoard((s) => s.activeBoard);
  const diffTexts = useBoard((s) => s.diffTexts);
  const diffVersions = useBoard((s) => s.diffVersions);
  const requestDiff = useBoard((s) => s.requestDiff);
  const reviewAgentId = useBoard((s) => s.reviewAgentId);
  const setReviewAgent = useBoard((s) => s.setReviewAgent);
  const sendAgentMessage = useBoard((s) => s.sendAgentMessage);
  const forkOutput = useBoard((s) => s.forkOutput);
  const forkConversation = useBoard((s) => s.forkConversation);
  const forkOutputStates = useBoard((s) => s.forkOutputStates);
  const commentsByAgent = useBoard((s) => s.reviewComments);
  const addReviewComment = useBoard((s) => s.addReviewComment);
  const removeReviewComment = useBoard((s) => s.removeReviewComment);
  const notify = useBoard((s) => s.notify);
  const { openTerm } = usePanelActions();
  const [freshSendBaseline, setFreshSendBaseline] = useState<number | null>(null);
  const [conversationForkOpen, setConversationForkOpen] = useState(false);
  const [commentsConfirmOpen, setCommentsConfirmOpen] = useState(false);
  const [staleConfirmOpen, setStaleConfirmOpen] = useState(false);
  const [diffDelivery, setDiffDelivery] = useState<DiffDelivery | null>(null);

  const trees = useMemo(
    () =>
      orderedAgents(Object.values(agents))
        .filter((agent) => (agent.board_id ?? "main") === activeBoard)
        .filter((agent) => (agent.worktree || agent.branch) && (agent.status !== "exited" || (agent.files ?? 0) > 0)),
    [agents, activeBoard],
  );

  const selected = trees.find((agent) => agent.id === reviewAgentId) ?? trees[0];

  const selectedId = selected?.id;
  const selectedFiles = selected?.files ?? 0;
  const selectedDiffVersion = selectedId ? diffVersions[selectedId] ?? 0 : 0;

  useEffect(() => {
    if (selectedId && selectedId !== reviewAgentId) setReviewAgent(selectedId);
  }, [selectedId, reviewAgentId, setReviewAgent]);

  useEffect(() => {
    setFreshSendBaseline(null);
    setCommentsConfirmOpen(false);
    setStaleConfirmOpen(false);
    setDiffDelivery(null);
  }, [selectedId]);

  useEffect(() => {
    if (selectedId) requestDiff(selectedId);
  }, [selectedId, selectedFiles, requestDiff]);

  const diff = selected ? diffTexts[selected.id] : undefined;
  const dirty = trees.reduce((count, agent) => count + (agent.files ?? 0), 0);
  const conflicts = useMemo(() => {
    // Cross-worktree collisions are real even when the collaborating agents
    // were placed on different Spaces. Compute globally, then surface entries
    // that involve at least one worktree visible in this Review queue.
    const visible = new Set(trees.map((agent) => agent.id));
    const allTrees = orderedAgents(Object.values(agents))
      .filter((agent) => (agent.worktree || agent.branch) && (agent.status !== "exited" || (agent.files ?? 0) > 0));
    return detectWorktreeConflicts(allTrees)
      .filter((conflict) => conflict.agents.some((agent) => visible.has(agent.id)));
  }, [agents, trees]);
  const conflictCounts = useMemo(() => conflictCountByAgent(conflicts), [conflicts]);
  const selectedName = selected?.name;
  const canChat = selected ? isChatAgentCommand(selected.command) : false;
  const selectedComments = selectedId ? commentsByAgent[selectedId] ?? NO_COMMENTS : NO_COMMENTS;
  const commentRows = useMemo(
    () => selectedComments.map((comment) => ({
      comment,
      current: diff == null ? true : isInlineCommentCurrent(diff, comment),
    })),
    [selectedComments, diff],
  );
  const staleCommentIds = useMemo(
    () => new Set(commentRows.filter((row) => !row.current).map((row) => row.comment.id)),
    [commentRows],
  );
  const staleComments = staleCommentIds.size;
  const preparedComments = useMemo(
    () => prepareInlineCommentsPrompt(selectedComments, staleCommentIds),
    [selectedComments, staleCommentIds],
  );
  const addInlineComment = useCallback((target: InlineReviewTarget, body: string) => {
    if (!selectedId) return;
    const comment: InlineReviewComment = { ...target, id: nextCommentId(), body: body.trim(), createdAt: Date.now() };
    addReviewComment(selectedId, comment);
  }, [selectedId, addReviewComment]);
  const removeInlineComment = useCallback((commentId: string) => {
    if (!selectedId) return;
    removeReviewComment(selectedId, commentId);
  }, [selectedId, removeReviewComment]);
  const deliverInlineComments = useCallback((allowStale = false) => {
    if (!selectedId || selectedComments.length === 0) return;
    if (staleComments > 0 && !allowStale) {
      setStaleConfirmOpen(true);
      return;
    }
    if (preparedComments.omittedCount > 0) {
      notify("review comments are too large to send together; remove one or shorten them");
      return;
    }
    const sentCommentIds = selectedComments.map((comment) => comment.id);
    const subject = `${sentCommentIds.length} review comment${sentCommentIds.length === 1 ? "" : "s"}`;
    const recipient = selectedName ?? "agent";
    const sent = sendAgentMessage(selectedId, preparedComments.prompt, (receipt) => {
      notifyDeliveryReceipt(notify, subject, recipient, receipt);
      if (receipt.status === "written") {
        for (const commentId of sentCommentIds) removeReviewComment(selectedId, commentId);
      }
    });
    if (!sent) notify("review comments were not sent");
  }, [selectedId, selectedComments, staleComments, preparedComments, sendAgentMessage, notify, selectedName, removeReviewComment]);
  const sendInlineComments = useCallback(() => {
    if (!selectedId || selectedComments.length === 0 || freshSendBaseline !== null) return;
    if (preparedComments.omittedCount > 0) {
      notify("review comments are too large to send together; remove one or shorten them");
      return;
    }
    // Never validate against a possibly old diff. Refresh first, then the
    // effect below delivers only after this agent's diff response arrives.
    setFreshSendBaseline(selectedDiffVersion);
    requestDiff(selectedId);
  }, [selectedId, selectedComments.length, freshSendBaseline, preparedComments.omittedCount, selectedDiffVersion, requestDiff, notify]);
  useEffect(() => {
    if (freshSendBaseline === null || selectedDiffVersion <= freshSendBaseline) return;
    setFreshSendBaseline(null);
    deliverInlineComments();
  }, [freshSendBaseline, selectedDiffVersion, deliverInlineComments]);
  useEffect(() => {
    if (freshSendBaseline === null) return;
    const timeout = window.setTimeout(() => {
      setFreshSendBaseline(null);
      notify("review diff refresh timed out; comments were not sent");
    }, 6_000);
    return () => window.clearTimeout(timeout);
  }, [freshSendBaseline, notify]);
  useEffect(() => {
    if (staleConfirmOpen && staleComments === 0) setStaleConfirmOpen(false);
  }, [staleConfirmOpen, staleComments]);
  const addToChat = useCallback((file: DiffFile, hunk?: DiffHunk) => {
    if (!selectedId || !selected) return;
    setDiffDelivery({
      prompt: buildReviewPrompt(file, hunk),
      filePath: file.path,
      scope: hunk ? "hunk" : "file",
      hunkHeader: hunk?.header,
      recipientId: selectedId,
      recipientName: selected.name,
      recipientDetail: `${selected.status}${selected.command ? ` · ${selected.command}` : ""}`,
    });
  }, [selectedId, selected]);
  const forkPending = selectedId ? Boolean(forkOutputStates[selectedId]) : false;
  const forkSelectedOutput = useCallback(() => {
    if (!selectedId || forkPending) return;
    void forkOutput(selectedId).then((forkedId) => {
      if (forkedId) setReviewAgent(forkedId);
    });
  }, [selectedId, forkPending, forkOutput, setReviewAgent]);
  const forkSelectedConversation = useCallback((goal: string, includeTerminal: boolean, beforeSeq?: number, checkpointEventId?: string) => {
    if (!selectedId || forkPending) return;
    setConversationForkOpen(false);
    void forkConversation(selectedId, goal, includeTerminal, beforeSeq, checkpointEventId).then((forkedId) => {
      if (forkedId) setReviewAgent(forkedId);
    });
  }, [selectedId, forkPending, forkConversation, setReviewAgent]);

  return (
    <div style={{ ...panelRoot, padding: "10px 12px" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "0 2px 8px",
          borderBottom: "1px solid var(--cv-glass-edge)",
          flex: "none",
        }}
      >
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)" }}>
          {trees.length} {trees.length === 1 ? "worktree" : "worktrees"}
          {dirty > 0 ? ` · ${dirty} changed` : ""}
          {conflicts.length > 0 ? ` · ${conflicts.length} shared` : ""}
        </span>
        {selected && (
          <>
            <button
              className="cv-mini-btn"
              title={`reload diff for ${selected.name}`}
              onClick={() => requestDiff(selected.id)}
            >
              refresh
            </button>
            <button
              className="cv-mini-btn"
              title={`fork ${selected.name}'s files into a fresh worktree/agent (conversation is not copied)`}
              disabled={forkPending}
              onClick={forkSelectedOutput}
            >
              {forkPending ? "forking…" : "fork output"}
            </button>
            <button
              className="cv-mini-btn"
              title={`fork ${selected.name}'s conversation into a copied worktree; exact provider history when supported, visible seed otherwise`}
              disabled={forkPending}
              onClick={() => setConversationForkOpen(true)}
            >
              fork conversation
            </button>
            <button
              className="cv-mini-btn"
              title="copy the visible unified diff"
              disabled={!diff}
              onClick={() => {
                if (!diff) return;
                if (!navigator.clipboard) {
                  notify("clipboard unavailable");
                  return;
                }
                void navigator.clipboard.writeText(diff).then(
                  () => notify("diff copied"),
                  () => notify("could not copy diff"),
                );
              }}
            >
              copy diff
            </button>
            <button
              className="cv-mini-btn"
              title={`open ${selected.name}'s terminal`}
              onClick={() => openTerm({ id: selected.id, name: selected.name })}
            >
              terminal
            </button>
          </>
        )}
      </div>

      {conflicts.length > 0 && (
        <div
          data-testid="conflict-radar"
          style={{
            flex: "none",
            margin: "8px 0 0",
            padding: "8px 10px",
            border: "1px solid color-mix(in srgb, var(--cv-waiting) 34%, var(--cv-glass-edge))",
            borderRadius: 10,
            background: "color-mix(in srgb, var(--cv-waiting) 8%, transparent)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: "var(--cv-text-xxs)" }}>
            <strong style={{ color: "var(--cv-waiting)", fontWeight: 650 }}>Conflict radar</strong>
            <span style={{ color: "var(--cv-ink-faint)" }}>
              {conflicts.length} uncommitted file{conflicts.length === 1 ? "" : "s"} touched by multiple worktrees
            </span>
          </div>
          {conflicts.slice(0, 4).map((conflict) => (
            <div key={`${conflict.scope}:${conflict.path}`} style={{ ...mono, display: "flex", gap: 8, minWidth: 0, color: "var(--cv-ink-dim)" }}>
              <code style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={conflict.path}>{conflict.path}</code>
              <span style={{ flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-ink-faint)" }} title={conflict.agents.map((agent) => agent.name).join(", ")}>
                {conflict.agents.map((agent) => agent.name).join(" + ")}
              </span>
            </div>
          ))}
          {conflicts.length > 4 && (
            <div style={{ ...mono, color: "var(--cv-ink-faint)" }}>+{conflicts.length - 4} more shared files</div>
          )}
        </div>
      )}

      {trees.length === 0 ? (
        <EmptyState compact icon="worktrees" title="No worktrees to review">
          Spawn an agent in a workspace and its uncommitted output appears here as a file-by-file review.
        </EmptyState>
      ) : (
        <>
          <div
            style={{
              display: "flex",
              gap: 6,
              overflowX: "auto",
              padding: "8px 0",
              flex: "none",
            }}
          >
            {trees.map((agent) => {
              const active = selected?.id === agent.id;
              return (
                <button
                  key={agent.id}
                  onClick={() => setReviewAgent(agent.id)}
                  title={`review ${agent.name}`}
                  style={{
                    flex: "0 0 auto",
                    width: 168,
                    border: `1px solid ${active ? "var(--cv-accent)" : "var(--cv-glass-edge)"}`,
                    borderRadius: 10,
                    background: active ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.025)",
                    color: "var(--cv-ink)",
                    padding: "7px 9px",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <div style={{ fontSize: "var(--cv-text-xxs)", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {agent.name}
                  </div>
                  <div style={{ ...mono, marginTop: 3, color: "var(--cv-ink-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={agent.branch}>
                    {agent.branch ?? "—"}
                  </div>
                  <div style={{ marginTop: 4, display: "flex", alignItems: "center", gap: 5, fontSize: "var(--cv-text-xxs)", color: (agent.files ?? 0) > 0 ? "var(--cv-waiting)" : "var(--cv-ink-faint)" }}>
                    <span>{(agent.files ?? 0) > 0 ? `${agent.files} changed` : "clean"}</span>
                    {(conflictCounts.get(agent.id) ?? 0) > 0 && (
                      <span
                        title={`${conflictCounts.get(agent.id)} shared uncommitted file${conflictCounts.get(agent.id) === 1 ? "" : "s"} touched by another worktree`}
                        style={{ color: "var(--cv-waiting)", fontWeight: 650 }}
                      >
                        · overlap
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
          {selectedComments.length > 0 && (
            <div
              data-testid="review-comment-tray"
              style={{
                flex: "none",
                marginBottom: 7,
                border: "1px solid var(--cv-glass-edge)",
                borderRadius: 10,
                background: "rgba(255,255,255,0.03)",
                overflow: "hidden",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 9px", borderBottom: "1px solid var(--cv-glass-edge)", fontSize: "var(--cv-text-xxs)" }}>
                <strong style={{ color: "var(--cv-ink)", fontWeight: 650, flex: "none" }}>Review diff → {selectedName ?? "agent"}</strong>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-ink-faint)" }}>
                  {selectedComments.length} comment{selectedComments.length === 1 ? "" : "s"} · {preparedComments.bytes} B
                  {preparedComments.truncated ? " · payload trimmed" : ""}
                  {staleComments > 0 ? ` · ${staleComments} stale` : ""}
                </span>
                <button
                  type="button"
                  className="cv-mini-btn"
                  disabled={!canChat || freshSendBaseline !== null || preparedComments.omittedCount > 0}
                  title={staleComments > 0
                    ? "refresh the diff, then confirm whether stale references should be sent anyway"
                    : preparedComments.omittedCount > 0
                      ? "the batch is too large; remove or shorten comments"
                      : freshSendBaseline !== null
                        ? "refreshing the diff before sending"
                        : `refresh the diff and send ${selectedComments.length} comments to ${selectedName ?? "agent"}`}
                  onClick={() => setCommentsConfirmOpen(true)}
                >
                  {freshSendBaseline !== null ? "checking diff…" : "send comments"}
                </button>
              </div>
              <div style={{ maxHeight: 112, overflowY: "auto", padding: "6px 9px", display: "flex", flexDirection: "column", gap: 6 }}>
                {commentRows.map(({ comment, current }) => (
                  <div key={comment.id} style={{ display: "flex", alignItems: "baseline", gap: 7, minWidth: 0, fontSize: "var(--cv-text-xxs)" }}>
                    <code style={{ ...mono, flex: "none", color: current ? "var(--cv-accent)" : "var(--cv-blocked)" }}>
                      {comment.filePath}:{inlineCommentLine(comment) ?? "?"}
                    </code>
                    {!current && <span style={{ flex: "none", color: "var(--cv-blocked)", fontWeight: 650 }}>stale</span>}
                    <span style={{ ...mono, flex: "0 1 150px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-ink-faint)" }} title={comment.lineText}>
                      {comment.lineText}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cv-ink)" }} title={comment.body}>
                      {comment.body}
                    </span>
                    <button
                      type="button"
                      className="cv-mini-btn"
                      title="remove this review comment"
                      onClick={() => removeInlineComment(comment.id)}
                    >
                      remove
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
            <DiffView diff={diff} emptyLabel={selected ? "clean tree" : "select a worktree"} onAddToChat={canChat ? addToChat : undefined} onComment={canChat ? addInlineComment : undefined} commentScope={selectedId} />
          </div>
        </>
      )}
    {selected && commentsConfirmOpen && selectedComments.length > 0 && (
      <DeliveryConfirmDialog
        kind="diff comments"
        recipient={selected.name}
        recipientDetail={`${selected.status}${selected.command ? ` · ${selected.command}` : ""}`}
        origin={`uncommitted diff · ${selected.branch ?? selected.worktree ?? selected.name}`}
        bytes={preparedComments.bytes}
        included={[
          `${preparedComments.includedCount} comment${preparedComments.includedCount === 1 ? "" : "s"} across ${new Set(selectedComments.map((comment) => comment.filePath)).size} file${new Set(selectedComments.map((comment) => comment.filePath)).size === 1 ? "" : "s"}`,
          ...[...new Set(selectedComments.map((comment) => comment.filePath))].slice(0, 4),
          "diff freshness: refreshed immediately before delivery",
          ...(staleComments > 0 ? [`${staleComments} stale reference${staleComments === 1 ? "" : "s"} will be rechecked before sending`] : []),
        ]}
        excerpt={excerptDeliveryPayload(preparedComments.prompt)}
        confirmLabel="Send comments"
        close={() => setCommentsConfirmOpen(false)}
        confirm={() => {
          sendInlineComments();
          return true;
        }}
      />
    )}
    {selected && staleConfirmOpen && selectedComments.length > 0 && (
      <DeliveryConfirmDialog
        kind="stale diff comments"
        recipient={selected.name}
        recipientDetail={`${selected.status}${selected.command ? ` · ${selected.command}` : ""}`}
        origin={`outdated diff references · ${selected.branch ?? selected.worktree ?? selected.name}`}
        bytes={preparedComments.bytes}
        included={[
          `${staleComments} stale reference${staleComments === 1 ? "" : "s"} no longer ${staleComments === 1 ? "matches" : "match"} the refreshed diff`,
          "outdated comments keep their original quoted line as reference data",
          "send only if the original line still gives enough context",
        ]}
        excerpt={excerptDeliveryPayload(preparedComments.prompt)}
        confirmLabel="Send anyway"
        close={() => setStaleConfirmOpen(false)}
        confirm={() => {
          deliverInlineComments(true);
          return true;
        }}
      />
    )}
    {diffDelivery && (
      <DeliveryConfirmDialog
        kind="diff context"
        recipient={diffDelivery.recipientName}
        recipientDetail={diffDelivery.recipientDetail}
        origin={`uncommitted diff · ${diffDelivery.filePath}`}
        bytes={deliveryBytes(diffDelivery.prompt)}
        included={[
          `scope: ${diffDelivery.scope}`,
          ...(diffDelivery.hunkHeader ? [`hunk: ${diffDelivery.hunkHeader}`] : []),
          "diff snapshot: as shown when this delivery was opened",
        ]}
        excerpt={excerptDeliveryPayload(diffDelivery.prompt)}
        confirmLabel={`Send ${diffDelivery.scope}`}
        close={() => setDiffDelivery(null)}
        confirm={() => sendAgentMessage(
          diffDelivery.recipientId,
          diffDelivery.prompt,
          (receipt) => notifyDeliveryReceipt(notify, "review context", diffDelivery.recipientName, receipt),
        )}
      />
    )}
    {selected && conversationForkOpen && (
      <ConversationForkDialog
        agent={selected}
        pending={forkPending}
        close={() => setConversationForkOpen(false)}
        confirm={forkSelectedConversation}
      />
    )}
    </div>
  );
}
