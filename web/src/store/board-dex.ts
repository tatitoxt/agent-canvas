import { projectMessageError, projectThreadBlock } from "./projectThread";
import { describeAgentCommands, resolveAgentCommand } from "../agentChoices";
import { ptyBufferCursor, ptyBufferWindow } from "../board/ptyBufferMeta";
import { coordinatorInputRequestId, type CoordinatorInputResult } from "../daemon/client";
import { coordinatorInputInFlight, claimCoordinatorInput, forgetCoordinatorReceipt, holdCoordinatorInputWatch, markCoordinatorUnconfirmed, pendingCoordinatorReceipts, releaseCoordinatorInput, rememberCoordinatorReceipt } from "./coordinatorRequests";
import type { BoardState, LiveAgent } from "./board";

type DexSet = (partial: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>)) => void;
type DexGet = () => BoardState;

type DexSliceDeps = {
  coordinatorInput: (agentId: string, canvasId: string, boardId: string, bytes: Uint8Array, requestId?: string, inputMode?: "terminal_pty" | "prompt_text") => Promise<CoordinatorInputResult>;
  activeReplyWatches: Map<string, () => void>;
  reserveAgentName: (base: string, existing: Set<string>) => string;
  clearPendingAgentName: (name: string, requestId?: string) => void;
  threadKeyForCanvas: (canvasId: string | null | undefined) => string | null;
  logLine: (log: BoardState["threadLog"], role: BoardState["threadLog"][number]["role"], text: string, agentId?: string, storageKey?: string | null) => BoardState["threadLog"];
  dexReplyPatch: (state: BoardState, originKey: string | null, text: string, agentId?: string, receiptId?: string) => Partial<BoardState> | BoardState;
  persistCanvasValue: <T>(baseKey: string, canvasId: string | null | undefined, value: T) => boolean;
  describeDexHelp: () => string;
  DEX_PANEL_ALIASES: Record<string, string>;
  DEX_MAX_PARALLEL_AGENTS: number;
  dexSuggestions: (input: string, examples: { text: string; match?: string }[], mention?: boolean) => string[];
  dexRecovery: (reason: string, suggestions: string[], ambiguous?: boolean) => string;
  unrecognizedDexCommand: (input: string, boards: Record<string, string>) => string;
  resolveAgent: (agents: LiveAgent[], q: string) => { agent: LiveAgent; label: string } | undefined;
  orderedAgents: (agents: LiveAgent[]) => LiveAgent[];
  describeAgentMatch: (agents: LiveAgent[], query: string) => string;
  watchReply: (
    get: () => BoardState,
    post: (text: string, agentId: string) => void,
    agentId: string,
    name: string,
    before: Uint8Array | undefined,
    sent: string,
    sentAtEnd?: number,
  ) => () => void;
  ANSI_RX: RegExp;
};

export function createDexSlice(set: DexSet, get: DexGet, deps: DexSliceDeps): Pick<BoardState, "commandAgents" | "quickRequest" | "threadSend" | "sendAgentMessage" | "sendProjectMessage"> {
  const {
    coordinatorInput,
    activeReplyWatches,
    reserveAgentName,
    clearPendingAgentName,
    threadKeyForCanvas,
    logLine,
    dexReplyPatch,
    persistCanvasValue,
    describeDexHelp,
    DEX_PANEL_ALIASES,
    DEX_MAX_PARALLEL_AGENTS,
    dexSuggestions,
    dexRecovery,
    unrecognizedDexCommand,
    resolveAgent,
    orderedAgents,
    describeAgentMatch,
    watchReply,
    ANSI_RX,
  } = deps;

  const usesAcpPrompt = (agent: LiveAgent): boolean =>
    agent.session?.capabilities?.input === "acp_prompt"
    || (get().acpPromptInputSupported && agent.command?.trimStart().startsWith("acp:") === true);

  const submitInput = (
    post: (text: string, agentId?: string, receiptId?: string) => void,
    agent: LiveAgent,
    label: string,
    text: string,
    payload: Uint8Array,
    onReceipt?: (receipt: CoordinatorInputResult) => void,
    inputMode: "terminal_pty" | "prompt_text" = "terminal_pty",
  ): boolean => {
    const id = agent.id;
    const before = get().ptyBuffers[id];
    const beforeEnd = Math.max(
      ptyBufferWindow(before)?.end ?? 0,
      ptyBufferCursor(id) ?? 0,
      agent.output_bytes ?? 0,
    );
    const startWatch = () => watchReply(get, post, id, label, before, text, beforeEnd);
    const startWatchFromApproval = () => {
      const approvedBefore = get().ptyBuffers[id];
      const approvedAgent = get().agents[id];
      const approvedBeforeEnd = Math.max(
        ptyBufferWindow(approvedBefore)?.end ?? 0,
        ptyBufferCursor(id) ?? 0,
        approvedAgent?.output_bytes ?? 0,
      );
      activeReplyWatches.get(id)?.();
      watchReply(get, post, id, label, approvedBefore, text, approvedBeforeEnd);
    };
    const canvasId = get().canvasId;
    if (!get().coordinatorInputAckSupported || canvasId === null) {
      if (inputMode === "prompt_text") {
        post(`${label}: structured ACP input requires the current Canvas control channel.`, id);
        onReceipt?.({ status: "rejected", message: "structured input requires coordinator receipts" });
        return true;
      }
      if (!get().sendInput(id, payload)) return false;
      activeReplyWatches.get(id)?.();
      startWatch();
      onReceipt?.({ status: "written" });
      return true;
    }
    if (!claimCoordinatorInput(canvasId, id)) {
      post(`${label}: awaiting a delivery receipt for the previous input.`, id);
      onReceipt?.({ status: "rejected", message: "awaiting a delivery receipt for the previous input" });
      return true;
    }
    activeReplyWatches.get(id)?.();
    const requestId = coordinatorInputRequestId();
    const boardId = agent.board_id ?? "main";
    const tracked = rememberCoordinatorReceipt(canvasId, { requestId, agentId: id, boardId, label });
    void coordinatorInput(id, canvasId, boardId, payload, requestId, inputMode).then((receipt) => {
      if (tracked && !pendingCoordinatorReceipts(canvasId).some((receipt) => receipt.requestId === requestId)) {
        onReceipt?.({ status: "unconfirmed", message: "delivery receipt expired before the terminal answered" });
        return;
      }
      onReceipt?.(receipt);
      const detail = receipt.message ? ` ${receipt.message}` : "";
      switch (receipt.status) {
        case "written":
          if (inputMode === "prompt_text") {
            post(`${label}: prompt accepted by Canvas; structured replies appear in the durable thread.`, id, requestId);
          } else if (get().canvasId === canvasId) {
            post(`${label}: input queued by Canvas; collecting reply.`, id, requestId);
            startWatch();
          } else {
            post(`${label}: input queued by Canvas. Open the original terminal to check the result.`, id, requestId);
          }
          break;
        case "held":
          post(`${label}: input awaiting approval. Review the pending input before approving or denying it.`, id, requestId);
          holdCoordinatorInputWatch(canvasId, id, startWatchFromApproval, (resolution) => {
            if (resolution === "approved") onReceipt?.({ status: "written" });
            else if (resolution === "denied") onReceipt?.({ status: "denied", message: "approval denied" });
            else onReceipt?.({ status: "unconfirmed", message: "approval outcome unavailable" });
          });
          break;
        case "denied":
          post(`${label}: input denied by the agent's policy.${detail}`, id, requestId);
          break;
        case "rejected":
          post(`${label}: input rejected.${detail}`, id, requestId);
          break;
        case "unconfirmed":
          post(`${label}: delivery unconfirmed. Check the terminal before retrying.${detail}`, id, requestId);
          markCoordinatorUnconfirmed(canvasId, requestId);
          return;
      }
      forgetCoordinatorReceipt(canvasId, requestId);
    }).catch(() => {
      post(`${label}: delivery unconfirmed. Check the terminal before retrying.`, id, requestId);
      markCoordinatorUnconfirmed(canvasId, requestId);
      onReceipt?.({ status: "unconfirmed", message: "delivery receipt failed" });
    }).finally(() => releaseCoordinatorInput(canvasId, id));
    return true;
  };
  return {
  sendProjectMessage: (canvas, agentId, text) => {
    const input = text.trim();
    if (!input || projectMessageError(text) || projectThreadBlock(get(), agentId, canvas)) return false;
    if (!get().sendAgentMessage(agentId, input)) return false;
    set((s) => ({ threadLog: logLine(s.threadLog, "you", input, agentId, threadKeyForCanvas(canvas)) }));
    return true;
  },
  sendAgentMessage: (agentId, text, onReceipt) => {
    const input = text.trim();
    const agent = get().agents[agentId];
    if (!input || !agent) return false;
    const threadKey = threadKeyForCanvas(get().canvasId);
    const post = (r: string, aid?: string, receiptId?: string) =>
      set((s) => dexReplyPatch(s, threadKey, r, aid, receiptId));
    if (!get().connected) {
      post("terminal connection is offline; message not sent", agentId);
      return false;
    }
    if (agent.status === "exited") {
      post(`${agent.name} already exited`, agentId);
      return false;
    }
    // A direct review action must not report an occupied target as queued.
    const canvasId = get().canvasId;
    if (canvasId !== null && get().coordinatorInputAckSupported && coordinatorInputInFlight(canvasId, agentId)) {
      post(`${agent.name}: awaiting a delivery receipt for the previous input.`, agentId);
      return false;
    }
    const structured = usesAcpPrompt(agent);
    const payload = new TextEncoder().encode(structured ? input : `${input}\r`);
    return submitInput(post, agent, agent.name, input, payload, onReceipt, structured ? "prompt_text" : "terminal_pty");
  },
  commandAgents: (orchId, text) => {
    const cur = get().orchestrators[orchId];
    if (!cur || !text.trim()) return;
    const threadKey = threadKeyForCanvas(get().canvasId);
    const post = (r: string, aid?: string, receiptId?: string) =>
      set((s) => dexReplyPatch(s, threadKey, r, aid, receiptId));
    const input = text.trim();
    const parallel = input.match(/^parallel\s+(\d+)\s+([\w-]+)\s+(.+)$/i);
    if (/^parallel\b/i.test(input) && !parallel) {
      post("usage: parallel <count> <cli> <task>");
      return;
    }
    const WORDN: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const m = input.match(/^(?:spawn|deploy)\s+(?:(?:(\d+)|(one|two|three|four|five|six))\s+)?([\w-]+?)(?:\s+task\s+(.+))?(?:\s+(?:agents?|consoles?|terminals?))?$/i);
    if (m) {
      const n = m[1] ? parseInt(m[1], 10) : m[2] ? WORDN[m[2].toLowerCase()] : 1;
      if (m[1] && n < 1) {
        post("spawn count must be at least 1");
        return;
      }
      const rawCommand = m[3].toLowerCase();
      const cli = resolveAgentCommand(rawCommand);
      if (!cli) {
        post(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!get().connected) {
        post("daemon is offline — no agents spawned; reconnect and try again");
        return;
      }
      const role = cli;
      const count = Math.min(n, 8);
      const existingNames = new Set(Object.values(get().agents).map((agent) => agent.name.toLowerCase()));
      let sent = 0;
      for (let i = 0; i < count; i++) {
        const baseName = n > 1 || existingNames.has(role) ? `${role}-${i + 1}` : role;
        const nm = reserveAgentName(baseName, existingNames);
        existingNames.add(nm.toLowerCase());
        const task = m[4]?.trim()
          ? `You are ${role} ${i + 1} on the team. Complete this task:\n\n${m[4].trim()}`
          : `You are ${role} ${i + 1} on the team — await the next message.`;
        if (get().delegate(orchId, nm, cli, task, undefined, undefined, cur.board)) sent++;
        else clearPendingAgentName(nm);
      }
      if (!sent) post("daemon connection is offline — no agents spawned; reconnect and try again");
      else {
        const cap = n > count ? ` (requested ${n}; capped at ${count})` : "";
        post(`spawn requests sent for ${sent === count ? count : `${sent}/${count}`} ${cli} agent${sent === 1 ? "" : "s"}${cap}; waiting for daemon confirmation`);
      }
      return;
    }
    if (parallel) {
      const requested = Number(parallel[1]);
      if (!Number.isSafeInteger(requested) || requested < 1) {
        post("parallel count must be a positive whole number");
        return;
      }
      const rawCommand = parallel[2].toLowerCase();
      const cli = resolveAgentCommand(rawCommand);
      if (!cli) {
        post(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!get().connected) {
        post("daemon is offline — no agents spawned; reconnect and try again");
        return;
      }
      const role = cli;
      const count = Math.min(requested, 8);
      const task = parallel[3].trim();
      const existingNames = new Set(Object.values(get().agents).map((agent) => agent.name.toLowerCase()));
      let sent = 0;
      for (let i = 0; i < count; i++) {
        const baseName = `${role}-${i + 1}`;
        const nm = reserveAgentName(baseName, existingNames);
        existingNames.add(nm.toLowerCase());
        const instruction = `You are ${role} ${i + 1} of ${count}, working in parallel. Complete this task independently. When finished, print exactly one final line in this format so the orchestrator can collect your result: CANVAS_RESULT: <concise findings or outcome>. Do not print that marker before the work is complete.\n\nTask:\n${task}`;
        if (get().delegate(orchId, nm, cli, instruction, undefined, undefined, cur.board)) sent++;
        else clearPendingAgentName(nm);
      }
      if (!sent) post("daemon connection is offline — no agents spawned; reconnect and try again");
      else {
        const cap = requested > count ? ` (requested ${requested}; capped at ${count})` : "";
        post(`parallel task sent to ${sent === count ? count : `${sent}/${count}`} ${cli} agent${sent === 1 ? "" : "s"}${cap}; waiting for daemon confirmation`);
      }
      return;
    }
    if (!get().connected) {
      post("daemon is offline — message not sent; reconnect and try again");
      return;
    }
    // Broadcast to wired consoles + every agent this orchestrator spawned.
    const targets = new Set(cur.wired);
    for (const e of Object.values(get().edges))
      if (e.from === orchId) targets.add(e.to);
    const liveTargets = [...targets].filter((aid) => {
      const agent = get().agents[aid];
      return agent && agent.status !== "exited";
    });
    if (!liveTargets.length) {
      post("no live agents are connected to this orchestrator; wire or spawn an agent first");
      return;
    }
    const failedTargets: string[] = [];
    let accepted = 0;
    for (const aid of liveTargets) {
      const agent = get().agents[aid];
      const structured = agent ? usesAcpPrompt(agent) : false;
      const targetPayload = new TextEncoder().encode(structured ? input : `${input}\r`);
      if (agent && submitInput(post, agent, agent.name, input, targetPayload, undefined, structured ? "prompt_text" : "terminal_pty")) accepted += 1;
      else failedTargets.push(agent?.name ?? aid);
    }
    const failures = failedTargets.length ? `; not sent to: ${failedTargets.join(", ")}` : "";
    if (!accepted) post(`message was not enqueued for any agent; failed: ${failedTargets.join(", ")}`);
    else post(`input enqueued for ${accepted}/${liveTargets.length} connected agents${failures}; collecting replies`);
  },
  quickRequest: (text) => {
    const t = text.trim().toLowerCase();
    const { bumpFont, undoMove, requestView, clearDone } = get();
    if (/^(?:hide|show) (?:chrome|panels|menus|ui)$/.test(t)) {
      const hidden = t.startsWith("hide ");
      set({ chromeHidden: hidden });
      return hidden ? "chrome hidden — the eye button brings it back" : "chrome shown";
    }
    if (/^(?:bigger|larger|increase text|bigger text|bigger terminal text|mas grande|más grande)$/.test(t)) {
      bumpFont(1);
      return `terminal font ${get().termFont}px`;
    }
    if (/^(?:smaller|shrink|decrease text|smaller text|smaller terminal text|mas chica|más chica)$/.test(t)) {
      bumpFont(-1);
      return `terminal font ${get().termFont}px`;
    }
    if (/^undo (?:gather|grouping|tidy)$/.test(t)) {
      get().undoGather();
      return "gather undone";
    }
    if (/^(?:undo|deshacer|deshacer movimiento)$/.test(t)) {
      return undoMove() ? "undid last layout change" : "nothing to undo";
    }
    if (/^(?:redo|rehacer)$/.test(t)) {
      return get().redoMove() ? "redid last layout change" : "nothing to redo";
    }
    if (/^(?:fit|fit view|reset view|zoom to fit|overview|encuadrar|ajustar vista)$/.test(t)) {
      requestView();
      return "fitted view";
    }
    if (/^(?:close|cerrar) terminal(?:s|es)?(?: cards?)?$/.test(t)) {
      const board = get().activeBoard;
      const n = Object.keys(get().termNodes[board] ?? {}).length;
      const tm = { ...get().termNodes, [board]: {} };
      persistCanvasValue("cv-termnodes", get().canvasId, tm);
      set({ termNodes: tm });
      return n ? `closed ${n} terminal card${n === 1 ? "" : "s"}` : "no terminal cards open";
    }
    if (/^(?:close panels?|close all panels|close cards?|close all cards|cerrar panel(?:es)?|cerrar tarjetas?)$/.test(t)) {
      return get().closeAllCards().then((closed) => closed ? "closed all panels" : "close canceled; cards were left open");
    }
    if (/^(?:tidy|gather|organize cards|ordenar|agrupar tarjetas)$/.test(t)) {
      const n = get().gatherLoose();
      return n === null ? "couldn't find room to gather the loose windows" : n ? `gathered ${n} loose window${n === 1 ? "" : "s"}` : "no loose windows to gather";
    }
    if (/^(?:clear|clean|clear done|clear finished|clear done agents|clear exited agents(?: on this board)?|limpiar|limpiar terminados)$/.test(t)) {
      if (!get().connected) return "daemon offline — reconnect before clearing finished agents";
      const n = clearDone();
      return n ? `cleared ${n} finished agent${n === 1 ? "" : "s"}` : "nothing to clear";
    }
    if (/^(?:(?:new|spawn|open) )?terminal(?: card)?$/.test(t)) {
      if (!get().connected) return "daemon is offline — terminal not spawned; reconnect and try again";
      if (!get().spawnTerminalAt({ x: 240 + Math.random() * 560, y: 120 + Math.random() * 240 })) {
        return "terminal spawn was not sent — daemon connection is unavailable";
      }
      return "terminal spawn request sent; waiting for daemon confirmation";
    }
    if (/^(?:(?:new|spawn|open) )?agent(?: spawner)?$/.test(t)) {
      get().setSpawnOpen(true);
      return "opening the agent spawner";
    }
    if (/^(?:help|commands|ayuda|comandos|\?)$/.test(t)) {
      return describeDexHelp();
    }
    const pm = t.match(/^(?:open |show )?(.+)$/);
    if (pm && Object.hasOwn(DEX_PANEL_ALIASES, pm[1])) {
      get().openPanelNode(DEX_PANEL_ALIASES[pm[1]]);
      return `opened ${pm[1]}`;
    }
    return unrecognizedDexCommand(t, get().boards);
  },
  threadSend: (text) => {
    const t = text.trim();
    if (!t) return;
    const threadKey = threadKeyForCanvas(get().canvasId);
    set((s) => ({ threadLog: logLine(s.threadLog, "you", text, undefined, threadKey) }));
    const reply = (r: string, aid?: string, receiptId?: string) =>
      set((s) => dexReplyPatch(s, threadKey, r, aid, receiptId));
    const replyQuick = (input: string) => {
      const result = get().quickRequest(input);
      const post = (message: string) => reply(message.startsWith("try:") ? `can't parse that — ${message}` : message);
      if (typeof result === "string") post(result);
      else void result.then(post);
    };
    const low = t.toLowerCase();
    // These commands enqueue daemon work; their completion arrives later.
    const daemonOnline = () => {
      if (get().connected) return true;
      reply("daemon is offline — request not sent; reconnect and try again");
      return false;
    };
    // "@<agent name> <message>" — type the message straight into that
    // agent's PTY (command the board without touching terminals). Names
    // have spaces ("Terminal 1"), so match the longest name prefix.
    if (t.startsWith("@")) {
      if (!get().connected) {
        reply("terminal connection is offline; message not sent");
        return;
      }
      const rest = t.slice(1);
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      // Cards display "Terminal N" — N is the index in this same ordering —
      // so "@Terminal 4 …" addresses the 4th agent, not a name match.
      // "@all / @everyone / @* <msg>" — broadcast to every live agent and
      // collect each reply into the thread.
      const all = rest.match(/^(?:all|everyone|\*)\s+(.*)$/is);
      if (all) {
        const msg = all[1].trim();
        const live = boardAgents.filter((a) => a.status !== "exited");
        if (!msg) reply(`@all needs a message`);
        else if (!live.length) reply("no live agents on this board");
        else {
          const sent = live.filter((a) => {
            const structured = usesAcpPrompt(a);
            // Interactive PTYs submit with CR. Structured ACP prompts are
            // natural-language text and must not receive a synthetic Enter.
            const payload = new TextEncoder().encode(structured ? msg : msg + "\r");
            return submitInput(
              reply,
              a,
              `Terminal ${boardAgents.indexOf(a) + 1}`,
              msg,
              payload,
              undefined,
              structured ? "prompt_text" : "terminal_pty",
            );
          });
          if (!sent.length) {
            reply("terminal connection is offline; message not sent");
            return;
          }
          reply(`input enqueued for ${sent.length === live.length ? "all" : `${sent.length}/${live.length}`} agents; collecting replies: ${msg.slice(0, 60)}`);
        }
        return;
      }
      const terminalMention = (a: LiveAgent) => `@Terminal ${boardAgents.indexOf(a) + 1} <message>`;
      const tm = rest.match(/^terminal\s+(\d+)\s+(.*)$/is);
      let target: (typeof boardAgents)[number] | undefined;
      let label = "";
      let labelLen = 0;
      if (tm) {
        target = boardAgents[parseInt(tm[1], 10) - 1];
        label = `Terminal ${tm[1]}`;
        labelLen = tm[0].length - tm[2].length;
      } else {
        const matches = boardAgents
          .filter((a) => rest.toLowerCase().startsWith(a.name.toLowerCase() + " "))
          .sort((a, b) => b.name.length - a.name.length);
        const hit = matches[0];
        if (hit && matches[1]?.name.length === hit.name.length) {
          const choices = matches
            .filter((a) => a.name.length === hit.name.length && a.status !== "exited")
            .slice(0, 3)
            .map(terminalMention);
          reply(dexRecovery("That name matches multiple agents.", choices.length ? choices : ["status"], true));
          return;
        }
        if (hit) {
          target = hit;
          label = hit.name;
          labelLen = hit.name.length;
        }
      }
      if (!target) {
        const active = boardAgents.filter((a) => a.status !== "exited");
        const examples = active.flatMap((a) => {
          const label = `Terminal ${boardAgents.indexOf(a) + 1}`;
          const names = boardAgents.filter((other) => other.name.toLowerCase() === a.name.toLowerCase()).length === 1
            ? [a.name, label] : [label];
          return names.map((name) => ({ text: `@${name} <message>`, match: name }));
        });
        const suggestions = dexSuggestions(rest, examples, true);
        const fallback = active.length === 1 ? terminalMention(active[0])
          : active.length ? "@Terminal <number> <message>" : "status";
        reply(dexRecovery("No agent matches that mention on this board.", suggestions.length ? suggestions : [fallback]));
      } else if (target.status === "exited") {
        reply(`${label || target.name} already exited`);
      } else {
        const msg = rest.slice(labelLen).trim();
        if (!msg) reply(`@${label || target.name} needs a message`);
        else {
          const name = label || target.name;
          const structured = usesAcpPrompt(target);
          const payload = new TextEncoder().encode(structured ? msg : msg + "\r");
          if (!submitInput(reply, target, name, msg, payload, undefined, structured ? "prompt_text" : "terminal_pty")) {
            reply("terminal connection is offline; message not sent");
            return;
          }
          reply(`input enqueued for ${name}; collecting reply: ${msg.slice(0, 60)}`);
        }
      }
      return;
    }
    const WORDN: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const sm = low.match(/^(?:spawn|deploy)\s+(?:(?:(\d+)|(one|two|three|four|five|six))\s+)?([\w-]+?)(?:\s+(?:agents?|consoles?|terminals?))?$/);
    if (sm) {
      const rawCommand = sm[3];
      const cli = resolveAgentCommand(rawCommand);
      if (!cli) {
        reply(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!daemonOnline()) return;
      const n = sm[1] ? parseInt(sm[1], 10) : sm[2] ? WORDN[sm[2]] : 1;
      if (sm[1] && n < 1) {
        reply("spawn count must be at least 1");
        return;
      }
      const count = Math.min(n, 8);
      let sent = 0;
      const existingNames = new Set(
        Object.values(get().agents)
          .filter((agent) => (agent.board_id ?? "main") === get().activeBoard)
          .map((agent) => agent.name.toLowerCase()),
      );
      for (let i = 0; i < count; i++) {
        const baseName = n > 1 ? `${cli}-${i + 1}` : cli;
        const name = reserveAgentName(baseName, existingNames);
        existingNames.add(name.toLowerCase());
        if (get().spawn(name, cli)) sent++;
        else clearPendingAgentName(name);
      }
      if (!sent) reply("daemon connection is offline — no agents spawned; reconnect and try again");
      else reply(`spawn requests sent for ${sent === count ? count : `${sent}/${count}`} × ${cli}; waiting for daemon confirmation`);
      return;
    }
    if (/^close (?:all )?(?:panels|cards|tools)$/.test(low)) {
      void get().closeAllCards().then((closed) => {
        reply(closed ? "closed all cards" : "close canceled; cards were left open");
      });
      return;
    }
    const km = low.match(/^(?:kill|stop|close)\s+(.+)$/);
    if (km && !/^all\b/.test(km[1])) {
      const q = km[1].trim();
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        const detail = describeAgentMatch(boardAgents, q);
        reply(low.startsWith("close ") && detail.startsWith("no agent matches ")
          ? unrecognizedDexCommand(low, get().boards)
          : detail);
      }
      else {
        if (!daemonOnline()) return;
        if (!get().kill(hit.agent.id)) {
          reply("daemon connection is offline — kill request not sent; reconnect and try again");
          return;
        }
        reply(`kill requested for ${hit.label}; confirm it in the board if prompted`);
      }
      return;
    }
    const am = low.match(/^(approve|allow|deny|reject)(?:\s+(.*))?$/);
    if (am) {
      const deny = am[1] === "deny" || am[1] === "reject";
      const q = am[2]?.trim() ?? "";
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      );
      const liveAgents = orderedAgents(boardAgents.filter((a) => a.status !== "exited"));
      const boardAgentIds = new Set(liveAgents.map((a) => a.id));
      const pending = Object.keys(get().approvals).filter((id) => boardAgentIds.has(id));
      if (!pending.length) {
        reply("nothing waiting for approval on this board");
        return;
      }
      // No arg → the single pending approval (error if ambiguous).
      const hit = q
        ? resolveAgent(/^terminal\s+\d+$/.test(q) ? boardAgents : liveAgents, q)
        : pending.length === 1
          ? { agent: get().agents[pending[0]], label: get().agents[pending[0]]?.name ?? "?" }
          : undefined;
      if (!hit?.agent) {
        reply(q ? describeAgentMatch(liveAgents, q) : `${pending.length} approvals pending — name one`);
        return;
      }
      if (hit.agent.status === "exited") {
        reply(`${hit.label} already exited`);
        return;
      }
      if (!get().approvals[hit.agent.id]) {
        reply(`${hit.label} has nothing pending`);
        return;
      }
      if (get().approvalRequests[hit.agent.id]) {
        reply(`an approval decision is already awaiting daemon confirmation for ${hit.label}`);
        return;
      }
      const line = get().approvals[hit.agent.id];
      if (!daemonOnline()) return;
      void (deny ? get().denyInput(hit.agent.id) : get().approveInput(hit.agent.id)).then((sent) => {
        if (!sent) {
          reply(`daemon connection is offline — ${deny ? "denial" : "approval"} request not sent; try again`);
          return;
        }
        reply(`${deny ? "denial" : "approval"} request sent for ${hit.label}: ${line}`);
      });
      return;
    }
    if (/^kill all$/.test(low)) {
      if (!daemonOnline()) return;
      const board = get().activeBoard;
      const ids = Object.values(get().agents)
        .filter((a) => (a.board_id ?? "main") === board && a.status !== "exited")
        .map((a) => a.id);
      if (!ids.length) {
        reply("no live agents on this board to kill");
        return;
      }
      let sent = 0;
      for (const id of ids) if (get().kill(id)) sent++;
      if (!sent) reply("kill requests were not sent — reconnect and try again");
      else reply(`kill requests sent for ${sent === ids.length ? sent : `${sent}/${ids.length}`} agent${sent === 1 ? "" : "s"}; confirm each in the board if prompted`);
      return;
    }
    const individualPauseResume = low.match(/^(pause|resume)\s+(?!all$)(.+)$/);
    if (individualPauseResume) {
      const action = individualPauseResume[1];
      const rawQuery = individualPauseResume[2].trim();
      const resumeConversation = action === "resume" && /^session\s+/i.test(rawQuery);
      const q = resumeConversation
        ? rawQuery.replace(/^session\s+/i, "").trim()
        : rawQuery;
      if (!q) {
        reply("usage: resume session <agent>");
        return;
      }
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      );
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        reply(describeAgentMatch(boardAgents, q));
      } else if (hit.agent.status === "exited" && resumeConversation) {
        if (!daemonOnline()) return;
        get().resumeAgent(hit.agent.id);
        reply(`conversation resume request sent for ${hit.label}; check daemon notifications for the result`);
      } else if (resumeConversation) {
        reply(`${hit.label} is still running; use resume ${hit.label} to continue a paused process`);
      } else if (hit.agent.status === "exited") {
        reply(`${hit.label} already exited`);
      } else {
        if (!daemonOnline()) return;
        const request = action === "pause"
          ? get().pauseAgent(hit.agent.id)
          : get().continueAgent(hit.agent.id);
        void Promise.resolve(request).then((sent) => {
          if (!sent) {
            reply(`${action} request failed for ${hit.label}; check the daemon notification for the reason`);
            return;
          }
          reply(`${action} request sent to ${hit.label}; watch daemon notifications for the result`);
        });
      }
      return;
    }
    if (/^pause(?:\s+all)?$/.test(low)) {
      if (!daemonOnline()) return;
      void Promise.resolve(get().pauseAll(get().activeBoard)).then((sent) => {
        reply(sent
          ? "pause request sent to live agents on this board; watch daemon notifications for the result"
          : "pause request failed; check the daemon notification for the reason");
      });
      return;
    }
    if (/^resume(?:\s+all)?$/.test(low)) {
      if (!daemonOnline()) return;
      const boardId = get().activeBoard;
      const live = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === boardId && a.status !== "exited",
      );
      const exited = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === boardId && a.status === "exited",
      );
      if (!live.length) {
        reply(exited.length
          ? `no live agents to resume; ${exited.length} exited conversation${exited.length === 1 ? "" : "s"} available — use resume session <agent>`
          : "no agents on this board to resume");
        return;
      }
      void Promise.resolve(get().resumeAll(get().activeBoard)).then((sent) => {
        reply(sent
          ? `resume request sent to live agents on this board${exited.length ? `; ${exited.length} exited conversation${exited.length === 1 ? "" : "s"} not included — use resume session <agent>` : ""}; watch daemon notifications for the result`
          : "resume request failed; check the daemon notification for the reason");
      });
      return;
    }
    const pm = low.match(/^(?:apply|use|load) preset\s+(.+)$/);
    if (pm) {
      const presets = get().presets[get().activeBoard] ?? {};
      const hit = Object.keys(presets).find((k) => k.toLowerCase() === pm[1].trim());
      if (hit) {
        const result = get().applyPreset(hit);
        if (result.requested && result.sent < result.requested) {
          reply(result.sent
            ? `preset "${hit}" applied to existing agents; ${result.sent}/${result.requested} missing-agent spawn requests sent`
            : `preset "${hit}" applied to existing agents, but no missing-agent spawn requests were sent — reconnect and try again`);
        } else {
          reply(`applied preset "${hit}"${result.requested ? `; ${result.sent} spawn requests sent, waiting for daemon confirmation` : ""}`);
        }
      } else {
        reply(`no preset "${pm[1].trim()}" on this board`);
      }
      return;
    }
    const sp = t.match(/^save preset\s+(.+)$/i);
    if (sp) {
      get().savePreset(sp[1].trim());
      reply(`saved preset "${sp[1].trim()}"`);
      return;
    }
    if (/^show (?:chrome|panels|menus|ui)$/.test(low)) {
      replyQuick(low);
      return;
    }
    const PANELS = ["inbox", "automations", "loops", "presets", "history", "accounts", "memory", "notes", "artifacts", "vault", "skills", "settings", "canvas", "usage"];
    const om = low.match(/^(?:open|show|go to)\s+([\w\s]+?)$/);
    if (om) {
      const panelName = om[1].trim();
      const hit = PANELS.find((p) => panelName === p) ??
        (panelName === "juice" ? "usage" : undefined);
      if (hit) {
        get().requestNav(hit);
        reply(`opened ${hit}`);
        return;
      }
      // `go to <agent>` is also a natural focus command. Resolve it before
      // returning the panel router's unknown-command reply so agents named
      // `Terminal N` work here. A registered panel alias keeps precedence.
      if (low.startsWith("go to ")) {
        if (Object.hasOwn(DEX_PANEL_ALIASES, panelName)) {
          const panelAlias = DEX_PANEL_ALIASES[panelName];
          get().openPanelNode(panelAlias);
          reply(`opened ${panelName}`);
          return;
        }
        const boardAgents = Object.values(get().agents).filter(
          (a) => (a.board_id ?? "main") === get().activeBoard,
        );
        const agent = resolveAgent(boardAgents, panelName);
        if (agent) {
          get().requestFocus(agent.agent.id);
          reply(`focusing ${agent.label}`);
          return;
        }
        const ambiguity = describeAgentMatch(boardAgents, panelName);
        if (!ambiguity.startsWith("no agent matches ")) {
          reply(ambiguity);
          return;
        }
        reply(unrecognizedDexCommand(`open ${panelName}`, get().boards));
        return;
      }
      replyQuick(`open ${panelName}`);
      return;
    }
    const pdfm = t.match(/^(?:pdf|export\s+pdf)\s+(.+)$/i);
    if (pdfm) {
      const q = pdfm[1].replace(/[?.\s]+$/, "").trim();
      void import("../lib/boardDocs").then(({ buildDoc, buildAskDoc }) =>
        import("../lib/pdf").then(({ downloadPdf }) => {
          const kinds = ["overview", "onboarding", "architecture"] as const;
          const k = kinds.find((x) => q.toLowerCase().includes(x));
          const { title, md } = k ? buildDoc(k) : buildAskDoc(q);
          downloadPdf(title, md);
          get().artifactCreate("pdf", `PDF — ${title}`, undefined, md);
          reply(`exported "PDF — ${title}" → Downloads + Artifacts`);
        }),
      );
      return;
    }
    // Parse from the original input so task/file case is preserved. Resolve
    // the CLI separately, case-insensitively, through resolveAgentCommand.
    const parm = t.match(/^parallel\s+(\d+)\s+([\w-]+)\s+(.+)$/i);
    if (parm) {
      const rawCommand = parm[2];
      const cmd = resolveAgentCommand(rawCommand);
      if (!cmd) {
        reply(`unsupported CLI \"${rawCommand}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      const requested = parseInt(parm[1], 10);
      if (requested < 1) {
        reply("parallel worker count must be at least 1");
        return;
      }
      if (!daemonOnline()) return;
      const n = Math.min(requested, DEX_MAX_PARALLEL_AGENTS);
      const task = parm[3];
      let sent = 0;
      const existingNames = new Set(
        Object.values(get().agents)
          .filter((agent) => (agent.board_id ?? "main") === get().activeBoard)
          .map((agent) => agent.name.toLowerCase()),
      );
      for (let i = 0; i < n; i++) {
        const name = reserveAgentName(`${cmd}-p${i + 1}`, existingNames);
        existingNames.add(name.toLowerCase());
        if (get().spawn(
          name,
          cmd,
          undefined,
          undefined,
          undefined,
          `You are worker ${i + 1} of ${n} on a parallel task — each worker has its own worktree, work independently.\n\n${task}`,
        )) sent++;
        else clearPendingAgentName(name);
      }
      if (!sent) reply("daemon connection is offline — no parallel workers spawned; reconnect and try again");
      else {
        const capped = requested > DEX_MAX_PARALLEL_AGENTS
          ? ` (requested ${requested}; limit ${DEX_MAX_PARALLEL_AGENTS})`
          : "";
        reply(`spawn requests sent for ${sent === n ? n : `${sent}/${n}`} of ${requested} requested ${cmd} workers${capped} on "${task.slice(0, 60)}" — waiting for daemon confirmation`);
      }
      return;
    }
    const hoff = low.match(/^handoff\s+(.+?)(?:\s+to\s+(\w+))?\s*$/);
    if (hoff) {
      const q = hoff[1].replace(/[?.\s]+$/, "").trim();
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        reply(describeAgentMatch(boardAgents, q));
      } else {
        if (!daemonOnline()) return;
        if (!get().handoff(hit.agent.id, hoff[2])) {
          reply("handoff request was not sent — daemon connection is unavailable; reconnect and try again");
          return;
        }
        reply(`handoff request sent for ${hit.label} → ${hit.agent.name.replace(/-next(-\d+)?$/, "")}-next (${hoff[2] ?? hit.agent.command ?? "same cli"}); waiting for daemon confirmation`);
      }
      return;
    }
    const pm2 = low.match(/^(?:permission|perm)\s+(.+?)\s+(supervised|auto[-_ ]?accept|auto|full)$/);
    if (pm2) {
      const q = pm2[1].replace(/[?.\s]+$/, "").trim();
      const lvl = pm2[2].replace(/[- ]/g, "_");
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const hit = resolveAgent(boardAgents, q);
      if (!hit) {
        reply(describeAgentMatch(boardAgents, q));
      } else {
        if (!daemonOnline()) return;
        void Promise.resolve(get().setPermission(hit.agent.id, lvl)).then((sent) => {
          if (!sent) {
            reply(`permission change was not sent to ${hit.label} — reconnect and try again`);
            return;
          }
          reply(`permission change requested for ${hit.label} → ${lvl}; waiting for daemon confirmation`);
        });
      }
      return;
    }
    const shm = low.match(/^(?:share|publish)\s+(.+)$/);
    if (shm) {
      const q = shm[1].replace(/[?.\s]+$/, "").trim();
      const candidates = Object.values(get().artifacts).filter(
        (a) => a.board_id === get().activeBoard && a.title.toLowerCase().includes(q),
      );
      const exact = candidates.filter((a) => a.title.toLowerCase() === q);
      const matches = exact.length ? exact : candidates;
      if (matches.length > 1) {
        reply(`"${q}" matches multiple artifacts on this board: ${matches.map((a) => a.title).join(", ")} — name one more specifically`);
        return;
      }
      const hit = matches[0];
      if (!hit?.text) {
        reply(`no artifact "${q}" with contents on this board`);
        return;
      }
      void import("../lib/share").then(async ({ shareArtifactPdf }) => {
        try {
          const url = await shareArtifactPdf(hit.title.replace(/^PDF — /, ""), hit.text ?? "");
          void navigator.clipboard.writeText(url).catch(() => {});
          reply(`published "${hit.title}" → ${url} (copied — live while the app runs)`);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          reply(detail.includes("share storage limit")
            ? "publish capacity reached (128 links / 64 MiB); restarting releases capacity but invalidates existing links"
            : `publish failed: ${detail}`);
        }
      });
      return;
    }
    const ob = low.match(/^obsidian\s+(.+)$/);
    if (ob) {
      const text = t.replace(/^obsidian\s+/i, "").trim();
      const dir = get().vaultDir;
      if (!dir) {
        reply("no vault connected — open Explorer/Obsidian and pick your vault dir first");
        return;
      }
      if (!daemonOnline()) return;
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      if (/^(?:summary|recap|status|digest)$/.test(text.toLowerCase())) {
        const { activeBoard, agents: allAgents, boards, notes: allNotes } = get();
        const boardAgents = Object.values(allAgents).filter(
          (a) => (a.board_id ?? "main") === activeBoard,
        );
        const boardNotes = Object.values(allNotes ?? {}).filter(
          (n) => n.board_id === activeBoard,
        );
        const boardName = boards[activeBoard] ?? activeBoard;
        const lines = [
          `## ${stamp} — ${boardName} recap`,
          ...boardAgents.map((a) => {
            const status = a.statusSource === "heuristic"
              ? `${a.status} (inferred from terminal)`
              : a.statusSource === "stored"
                ? `${a.status} (restored; verify)`
                : a.status;
            return `- ${a.name} · ${a.command ?? "?"} · ${status}`;
          }),
          ...(boardNotes.length
            ? ["", "### open notes", ...boardNotes.map(
                (n) => `- [${n.col}] ${n.text}`,
              )]
            : []),
        ];
        if (!get().vaultAppend("canvas-dex.md", lines.join("\n"))) {
          reply("Obsidian recap was not sent — daemon connection is unavailable");
          return;
        }
        reply(
          `Obsidian recap write requested for ${boardName} in canvas-dex.md; waiting for daemon confirmation`,
        );
        return;
      }
      if (!get().vaultAppend("canvas-dex.md", `- ${stamp} — ${text}`)) {
        reply("Obsidian write was not sent — daemon connection is unavailable");
        return;
      }
      reply("Obsidian write requested for canvas-dex.md; waiting for daemon confirmation");
      return;
    }
    const nm = low.match(/^(?:note|todo|task)(?=\s|[:=-])\s*[:=-]?\s*(.*)$/);
    if (nm?.[1]) {
      const text = t.replace(/^(?:note|todo|task)\s*[:=-]?\s*/i, "").trim();
      if (!daemonOnline()) return;
      if (!get().noteUpsert(null, "todo", text)) {
        reply("note request was not sent — daemon connection is unavailable");
        return;
      }
      reply(`note request sent: ${text.slice(0, 80)}; waiting for daemon confirmation`);
      return;
    }
    const nb = t.match(/^new\s+(?:board|space)\s+(.+)$/i);
    if (nb) {
      const name = nb[1].replace(/[?.\s]+$/, "").trim();
      if (!daemonOnline()) return;
      if (!get().createBoard(name)) {
        reply("board creation was not sent — daemon connection is unavailable");
        return;
      }
      reply(`board creation requested for "${name}"; waiting for daemon confirmation`);
      return;
    }
    const rm = low.match(/^run\s+(?:automation\s+)?(.+)$/);
    if (rm) {
      const q = rm[1].replace(/[?.\s]+$/, "").trim();
      const candidates = Object.values(get().automations);
      const exact = candidates.filter((a) => a.name.toLowerCase() === q);
      const matches = exact.length ? exact : candidates.filter((a) => a.name.toLowerCase().includes(q));
      if (matches.length === 1) {
        if (!daemonOnline()) return;
        void Promise.resolve(get().runAutomation(matches[0].id)).then((sent) => {
          if (!sent) {
            reply(`automation run was not sent for "${matches[0].name}" — reconnect and try again`);
            return;
          }
          reply(`automation run requested for "${matches[0].name}"; waiting for daemon confirmation`);
        });
      } else if (matches.length > 1) {
        reply(`"${q}" matches multiple automations: ${matches.map((a) => a.name).join(", ")} — name one more specifically`);
      } else {
        reply(`no automation "${q}"`);
      }
      return;
    }
    if (low === "new task") {
      get().focusSpawn();
      reply("spawn chooser is on the Orchestrator card");
      return;
    }
    const bm = low === "switch to" ? null : low.match(/^(?:board|space|switch(?:\s+to)?)\s+(.+)$/);
    if (bm) {
      const q = bm[1].replace(/[?.\s]+$/, "").replace(/^(?:board|space)\s+/, "").trim();
      const hit = Object.entries(get().boards).find(
        ([id, name]) =>
          name.toLowerCase() === q || id === q || name.toLowerCase().startsWith(q),
      );
      if (hit) {
        const switched = get().setActiveBoard(hit[0]);
        const report = (ok: boolean) => reply(ok ? `switched to ${hit[1]}` : "switch canceled; board was left open");
        if (typeof switched === "boolean") report(switched);
        else void switched.then(report);
      } else {
        reply(`no board "${q}" — boards: ${Object.values(get().boards).join(", ")}`);
      }
      return;
    }
    if (/^(?:fit|fit view|reset view|zoom to fit|zoom out|overview|whole board|encuadrar|ajustar vista)\??$/.test(low)) {
      get().requestView();
      reply("fitted the whole board");
      return;
    }
    const statusQuestion = low.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (/^(?:status|how are we|report|board state|what(?:'s| is) happening|what(?:'s| is) running|what agents are running|list agents|agent status|what needs attention|who needs me|what needs my attention|que esta pasando|que esta corriendo|que agentes estan corriendo|quien necesita mi atencion|que necesita mi atencion|estado de agentes)\??$/.test(statusQuestion)) {
      const boardId = get().activeBoard;
      const runningQuery = /^(?:what(?:'s| is) running|what agents are running|que esta corriendo|que agentes estan corriendo)\??$/.test(statusQuestion);
      const boardAgents = Object.values(get().agents).filter((a) => (a.board_id ?? "main") === boardId);
      const as = runningQuery ? boardAgents.filter((a) => a.status !== "exited") : boardAgents;
      if (!as.length) {
        reply(runningQuery ? "no live agents on this board" : "no agents on this board — 'spawn <cli>' to start");
        return;
      }
      const stateOf = (a: LiveAgent) => {
        // Process termination and pause are authoritative and must not be
        // hidden by an old attention flag. Other live states may be inferred
        // from PTY silence, so mark that uncertainty in Dex's summary.
        const status = a.status === "exited"
          ? "exited"
          : a.paused
            ? "paused"
            : get().attention[a.id]
              ? "needs attention"
              : a.status;
        return a.statusSource === "heuristic" ? `${status} (inferred from terminal)` :
          a.statusSource === "stored" ? `${status} (restored; verify)` : status;
      };
      const by = new Map<string, number>();
      for (const a of as) {
        const status = stateOf(a);
        by.set(status, (by.get(status) ?? 0) + 1);
      }
      const pending = Object.keys(get().approvals).filter((id) => as.some((a) => a.id === id));
      const names = pending.map((id) => get().agents[id]?.name ?? id).slice(0, 3);
      const boardName = get().boards[boardId] ?? boardId;
      const summary = [...by].map(([k, v]) => `${v} ${k}`).join(", ");
      reply(`${boardName}: ${as.length} ${runningQuery ? "live agent" : "agent"}${as.length === 1 ? "" : "s"} — ${summary}` +
        (pending.length ? `; ${pending.length} approval${pending.length === 1 ? "" : "s"} needed${names.length ? ` (${names.join(", ")}${pending.length > names.length ? ", …" : ""})` : ""}` : ""));
      return;
    }
    const fm = low.match(/^(?:focus|find|go to|show)\s+(?:agent|terminal)?\s*(.+)$/);
    if (fm) {
      const q = fm[1].trim();
      const boardAgents = Object.values(get().agents).filter((a) => (a.board_id ?? "main") === get().activeBoard);
      const hit = resolveAgent(boardAgents, q);
      if (hit) {
        get().requestFocus(hit.agent.id);
        reply(`focusing ${hit.label}`);
      } else {
        reply(describeAgentMatch(boardAgents, q));
      }
      return;
    }
    const ck =
      low.match(/^(?:check|peek|inspect|last(?:\s+line)?)\s+(?:on\s+|of\s+)?(.+)$/) ??
      low.match(/^what(?:'s| is)\s+(.+?)\s+doing\s*\??$/);
    if (ck) {
      const q = ck[1].replace(/[?.\s]+$/, "").trim();
      const boardAgents = Object.values(get().agents).filter(
        (a) => (a.board_id ?? "main") === get().activeBoard,
      ).sort((a, b) => (a.seenAt ?? 0) - (b.seenAt ?? 0));
      const ctm = q.match(/^terminal\s+(\d+)$/);
      const target = resolveAgent(boardAgents, q)?.agent;
      if (!target) {
        reply(describeAgentMatch(boardAgents, q));
      } else {
        const label = ctm ? `Terminal ${ctm[1]}` : target.name;
        const buf = get().ptyBuffers[target.id];
        const line = buf
          ? new TextDecoder()
              .decode(buf)
              .replace(ANSI_RX, "")
              .replace(/\r/g, "\n")
              .split("\n")
              .map((l) => l.trim())
              .filter(
                (l) => l && !l.endsWith("$") && !l.endsWith("%") && !l.endsWith("#"),
              )
              .pop()
          : "";
        reply(line ? `${label}: ${line.slice(0, 160)}` : `${label}: no output yet`);
      }
      return;
    }
    if (/^(?:help|commands|what can you do)\s*\??$/.test(low)) {
      reply(describeDexHelp());
      return;
    }
    if (/^(?:clear|wipe) thread$/.test(low)) {
      const storageKey = threadKeyForCanvas(get().canvasId);
      if (storageKey) localStorage.removeItem(storageKey);
      set({ threadLog: [{ role: "thread", text: "thread cleared" }] });
      if (storageKey) {
        try {
          localStorage.setItem(storageKey, JSON.stringify(get().threadLog));
        } catch {
          /* storage full — keep the confirmation in memory */
        }
      }
      return;
    }
    if (/^gather(?: all| (?:loose )?(?:cards|windows))?$/.test(low)) {
      const n = get().gatherLoose();
      reply(n === null ? "couldn't find room to gather the loose windows" : n ? `gathered ${n} loose window${n === 1 ? "" : "s"} into a group` : "no loose windows to gather");
      return;
    }
    if (/^hide (?:chrome|panels|menus|ui)$/.test(low)) {
      set({ chromeHidden: true });
      reply("chrome hidden — the eye button brings it back");
      return;
    }
    if (/^show (?:chrome|panels|menus|ui)$/.test(low)) {
      set({ chromeHidden: false });
      reply("chrome shown");
      return;
    }
    const st = t.match(/^(?:spawn|deploy)\s+([\w-]+)\s+(?:to|with task|task)\s+(.+)$/i);
    if (st) {
      const cli = resolveAgentCommand(st[1]);
      if (!cli) {
        reply(`unsupported CLI \"${st[1]}\" — supported: ${describeAgentCommands()}`);
        return;
      }
      if (!daemonOnline()) return;
      const existingNames = new Set(
        Object.values(get().agents)
          .filter((agent) => (agent.board_id ?? "main") === get().activeBoard)
          .map((agent) => agent.name.toLowerCase()),
      );
      const name = reserveAgentName(cli, existingNames);
      if (!get().spawn(name, cli, undefined, undefined, undefined, st[2])) {
        clearPendingAgentName(name);
        reply("agent spawn was not sent — daemon connection is unavailable");
        return;
      }
      reply(`spawn request sent for ${cli} with task: "${st[2].slice(0, 60)}"; waiting for daemon confirmation`);
      return;
    }
    if (/^(?:dossier|summary|summarize|summarise|digest|recap)(?:\s+(?:of\s+)?(?:this\s+)?(?:board|project|repo))?[?.!]*$/.test(low)) {
      if (!daemonOnline()) return;
      const boardId = get().activeBoard;
      const sent = get().studioDocNow(boardId);
      if (!sent) {
        reply("board dossier request was not sent — daemon connection is unavailable");
        return;
      }
      const boardName = get().boards[boardId] ?? boardId;
      reply(`board dossier requested for ${boardName}; it will open in Studio when ready`);
      return;
    }
    replyQuick(t);
  },
  };
}
