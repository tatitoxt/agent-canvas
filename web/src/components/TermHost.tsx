import { memo, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { useBoard } from "../store/board";
import { PtyWriteBuffer } from "../board/ptyWriteBuffer";
import { observeNearViewport } from "../lib/nearViewport";
import { countRender } from "../lib/renderProbe";
import { PtyResizeCoalescer } from "./ptyResizeCoalescer";
import { requiresPasteConfirmation, terminalPasteLineCount } from "../board/terminalPasteGuard";

/** The xterm core shared by the bottom drawer (TerminalPanel) and the
 * canvas terminal card (TermNode): mounts the emulator, replays the
 * scrollback buffer, pipes PTY bytes both ways, answers OSC color
 * queries, and keeps the PTY size in sync with the box. */
const DECOR = { matchBackground: "#5c4316", matchOverviewRuler: "#f5a524", activeMatchBackground: "#f5a524", activeMatchColorOverviewRuler: "#ffffff" };


/** tmux-style grouped clients: several TermHosts can mirror the same PTY
 * (split panes). One PTY has ONE size — the smallest pane wins, recomputed
 * on every resize, so both views render identically instead of fighting
 * over the width and corrupting reflow. */
type Mirror = { term: Terminal; fit: FitAddon; host: HTMLDivElement };
const mirrors = new Map<string, Set<Mirror>>();

/** PTY resize is expensive end to end: coalesce mousemove bursts so the
 * shell receives at most one size update per 140ms. */
const ptyResize = new PtyResizeCoalescer((agentId, cols, rows) => {
  useBoard.getState().resizePty(agentId, cols, rows);
});

function syncMirroredSize(agentId: string) {
  const set = mirrors.get(agentId);
  if (!set || set.size === 0) return;
  let cols = Infinity;
  let rows = Infinity;
  for (const m of set) {
    const d = m.fit.proposeDimensions();
    if (!d) continue;
    cols = Math.min(cols, d.cols);
    rows = Math.min(rows, d.rows);
  }
  if (!isFinite(cols) || !isFinite(rows) || cols < 1 || rows < 1) return;
  for (const m of set) {
    if (m.term.cols !== cols || m.term.rows !== rows) m.term.resize(cols, rows);
  }
  if (useBoard.getState().agents[agentId]?.status !== "exited") {
    ptyResize.schedule(agentId, cols, rows);
  }
}

export const TermHost = memo(function TermHost({ agentId }: { agentId: string }) {
  countRender("TermHost", agentId);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const termFont = useBoard((s) => s.termFont);
  // In-terminal find — a mini bar over the buffer (next/prev, Enter=next).
  const [findOpen, setFindOpen] = useState(false);
  const [findQ, setFindQ] = useState("");
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const cancelPasteRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (findOpen) findInputRef.current?.focus();
  }, [findOpen]);

  useEffect(() => {
    if (pendingPaste !== null) cancelPasteRef.current?.focus();
  }, [pendingPaste]);

  // Keep terminal shortcuts scoped to this pane. In particular, Cmd/Ctrl+F
  // should search scrollback without sending control characters to a TUI.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
    };
    host.addEventListener("keydown", onKeyDown, true);
    return () => host.removeEventListener("keydown", onKeyDown, true);
  }, []);

  useEffect(() => {
    const term = new Terminal({
      fontSize: useBoard.getState().termFont,
      fontFamily: "\"Hack\", \"JetBrains Mono\", \"SF Mono\", Menlo, Consolas, \"IBM Plex Mono\", ui-monospace, monospace",
      theme: {
        background: "#0a0b0e",
        foreground: "#eef1f5",
        cursor: "#f5a524",
        selectionBackground: "rgba(245,165,36,0.4)",
      },
      convertEol: true,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    searchRef.current = search;
    term.open(hostRef.current!);
    const mirror: Mirror = { term, fit, host: hostRef.current! };
    if (!mirrors.has(agentId)) mirrors.set(agentId, new Set());
    mirrors.get(agentId)!.add(mirror);
    syncMirroredSize(agentId);

    // Panning must never destroy this xterm, but an offscreen xterm should
    // not spend CPU parsing/painting either. Bytes are coalesced while the
    // terminal is outside the viewport halo and flushed in order when it
    // returns. PtyWriteBuffer's high-water fallback keeps the no-loss
    // guarantee bounded in memory even for pathological output streams.
    const writeBuffer = new PtyWriteBuffer((bytes) => term.write(bytes));
    const stopObservingVisibility = observeNearViewport(hostRef.current!, (near) => {
      writeBuffer.setActive(near);
    });

    const { attachPty, detachPty, sendInput, ptyBuffer, requestTranscript } = useBoard.getState();
    const history = ptyBuffer(agentId);
    if (history?.length) {
      // Replaying scrollback means this card is a restore, not a fresh
      // shell — mark it the way Deska does so the timeline stays honest.
      writeBuffer.push(new TextEncoder().encode("\x1b[2m\x1b[3m--- restored session ---\x1b[0m\r\n"));
      writeBuffer.push(history);
    }
    const onBytes = (bytes: Uint8Array | null) => {
      if (bytes === null) {
        // A daemon reconnect replays the scrollback from byte zero. Clear the
        // queue with the old stream so replay bytes cannot interleave with it.
        writeBuffer.reset();
        term.reset();
        return;
      }
      writeBuffer.push(bytes);
    };
    attachPty(agentId, onBytes);
    if (useBoard.getState().agents[agentId]?.status === "exited") {
      requestTranscript(agentId);
    }
    const alive = () => useBoard.getState().agents[agentId]?.status !== "exited";
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (!alive() || !requiresPasteConfirmation(text)) return;
      // A multiline paste can submit several shell commands at once. Hold it
      // before xterm handles the browser event and require an explicit choice.
      event.preventDefault();
      event.stopImmediatePropagation();
      setPendingPaste(text);
    };
    hostRef.current!.addEventListener("paste", onPaste, true);
    const sub = term.onData((d) => {
      if (alive()) sendInput(agentId, new TextEncoder().encode(d));
    });

    const reply = (text: string) =>
      sendInput(agentId, new TextEncoder().encode(`\x1b]${text}\x07`));
    const oscReplies: Record<number, string> = {
      10: "10;rgb:eeee/f1f1/f5f5",
      11: "11;rgb:0a0a/0b0b/0e0e",
      12: "12;rgb:f5f5/a5a5/2424",
    };
    const oscHandlers = Object.entries(oscReplies).map(([ps, answer]) =>
      term.parser.registerOscHandler(Number(ps), (data) => {
        if (data === "?") reply(answer);
        return true;
      })
    );

    const ro = new ResizeObserver(() => syncMirroredSize(agentId));
    ro.observe(hostRef.current!);
    termRef.current = term;

    return () => {
      stopObservingVisibility();
      hostRef.current?.removeEventListener("paste", onPaste, true);
      sub.dispose();
      oscHandlers.forEach((h) => h.dispose());
      detachPty(agentId, onBytes);
      ro.disconnect();
      mirrors.get(agentId)?.delete(mirror);
      syncMirroredSize(agentId);
      ptyResize.release(agentId, Boolean(mirrors.get(agentId)?.size));
      term.dispose();
      termRef.current = null;
      searchRef.current = null;
    };
  }, [agentId]);

  useEffect(() => {
    const activeMirrors = mirrors.get(agentId);
    if (!activeMirrors) return;
    for (const mirror of activeMirrors) {
      if (mirror.term.options.fontSize !== termFont) {
        mirror.term.options.fontSize = termFont;
        mirror.term.refresh(0, Math.max(0, mirror.term.rows - 1));
        mirror.fit.fit();
      }
    }
  }, [agentId, termFont]);

  const findInput = (
    <input
      ref={findInputRef}
      value={findQ}
      placeholder="find in buffer"
      aria-label="Find in terminal buffer"
      data-testid="terminal-find-input"
      onChange={(e) => {
        setFindQ(e.target.value);
        if (e.target.value) searchRef.current?.findNext(e.target.value, { decorations: DECOR });
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (e.shiftKey) searchRef.current?.findPrevious(findQ, { decorations: DECOR });
          else searchRef.current?.findNext(findQ, { decorations: DECOR });
        }
        if (e.key === "Escape") {
          setFindOpen(false);
          // Hand focus back to xterm — otherwise the next keystrokes are lost.
          termRef.current?.focus();
        }
      }}
      style={{
        width: 130,
        fontSize: "var(--cv-text-xxs)",
        padding: "3px 8px",
        borderRadius: 999,
        border: "1px solid var(--cv-glass-edge)",
        background: "rgba(18,18,20,0.92)",
        color: "var(--cv-ink)",
        outline: "none",
      }}
    />
  );

  return (
    <div className="min-h-0 flex-1" style={{ position: "relative", display: "flex", flexDirection: "column" }}>
      {findOpen && (
        <div
          className="nodrag"
          style={{
            display: "flex",
            gap: 4,
            alignItems: "center",
            justifyContent: "flex-end",
            padding: "2px 8px",
            borderBottom: "1px solid var(--cv-glass-edge)",
            background: "rgba(18,18,20,0.6)",
          }}
        >
          {findInput}
          <button
            title="previous match (shift+enter)"
            onClick={() => searchRef.current?.findPrevious(findQ)}
            style={{ background: "none", border: "none", color: "var(--cv-ink-dim)", cursor: "pointer", fontSize: "var(--cv-text-xxs)", padding: "0 2px" }}
          >
            ↑
          </button>
          <button
            title="next match (enter)"
            onClick={() => searchRef.current?.findNext(findQ)}
            style={{ background: "none", border: "none", color: "var(--cv-ink-dim)", cursor: "pointer", fontSize: "var(--cv-text-xxs)", padding: "0 2px" }}
          >
            ↓
          </button>
          <button
            title="close find"
            onClick={() => {
              setFindOpen(false);
              termRef.current?.focus();
            }}
            style={{ background: "none", border: "none", color: "var(--cv-ink-dim)", cursor: "pointer", fontSize: "var(--cv-text-xxs)", padding: "0 2px" }}
          >
            ✕
          </button>
        </div>
      )}
      {pendingPaste !== null && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={`terminal-paste-title-${agentId}`}
          data-testid="terminal-paste-confirmation"
          className="nodrag"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setPendingPaste(null);
              termRef.current?.focus();
            }
          }}
          style={{
            position: "absolute",
            inset: "auto 10px 10px",
            zIndex: 8,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid var(--cv-glass-edge)",
            background: "rgba(18,18,20,0.97)",
            boxShadow: "0 8px 28px rgba(0,0,0,0.45)",
            color: "var(--cv-ink)",
            fontSize: "var(--cv-text-xxs)",
          }}
        >
          <div id={`terminal-paste-title-${agentId}`} style={{ fontWeight: 600 }}>
            Paste {terminalPasteLineCount(pendingPaste)} lines into terminal?
          </div>
          <div style={{ color: "var(--cv-ink-dim)", marginTop: 3 }}>
            A multiline paste may run several commands. Review it before sending.
          </div>
          <pre
            aria-label="Paste preview"
            data-testid="terminal-paste-preview"
            style={{
              maxHeight: 96,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              margin: "8px 0 0",
              padding: "6px 8px",
              borderRadius: 6,
              background: "rgba(0,0,0,0.28)",
              color: "var(--cv-ink)",
              fontFamily: "var(--cv-font-mono)",
            }}
          >
            {pendingPaste.length > 1200 ? `${pendingPaste.slice(0, 1200)}\n… (truncated)` : pendingPaste}
          </pre>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 8 }}>
            <button
              ref={cancelPasteRef}
              type="button"
              aria-label="Cancel terminal paste"
              onClick={() => {
                setPendingPaste(null);
                termRef.current?.focus();
              }}
              style={{ border: "1px solid var(--cv-glass-edge)", borderRadius: 6, padding: "4px 9px", background: "transparent", color: "var(--cv-ink)", cursor: "pointer" }}
            >
              Cancel
            </button>
            <button
              type="button"
              aria-label="Paste into terminal"
              onClick={() => {
                const text = pendingPaste;
                setPendingPaste(null);
                if (useBoard.getState().agents[agentId]?.status !== "exited") {
                  useBoard.getState().sendInput(agentId, new TextEncoder().encode(text));
                }
                termRef.current?.focus();
              }}
              style={{ border: "1px solid var(--cv-accent)", borderRadius: 6, padding: "4px 9px", background: "color-mix(in srgb, var(--cv-accent) 18%, transparent)", color: "var(--cv-ink)", cursor: "pointer" }}
            >
              Paste anyway
            </button>
          </div>
        </div>
      )}
      <div data-testid="terminal-xterm-host" ref={hostRef} className="min-h-0 min-w-0 flex-1" style={{ minWidth: 0 }} />
      <div
        className="nodrag"
        style={{ position: "absolute", top: findOpen ? 30 : 6, right: 8, display: findOpen ? "none" : "flex", gap: 4, alignItems: "center", zIndex: 5 }}
      >
        <button
          title="find in terminal buffer"
          aria-label="Find in terminal buffer"
          onClick={() => setFindOpen((v) => !v)}
          style={{ background: "none", border: "none", color: findOpen ? "var(--cv-accent)" : "var(--cv-ink-dim)", cursor: "pointer", fontSize: "var(--cv-text-xs)", padding: "0 2px" }}
        >
          ⌕
        </button>
      </div>
    </div>
  );
});
