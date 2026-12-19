import { useEffect, useRef, useState } from "react";

/** One-click starting points — Deska's botoneable automation examples. */
const PRESETS = [
  { name: "morning digest", prompt: "Summarize what changed in this repo since yesterday and what is worth my attention today", mins: 1440 },
  { name: "hourly PR check", prompt: "Check the repo's open pull requests and report any that are waiting on me", mins: 60 },
  { name: "water break", prompt: "Post a short reminder to drink water and stretch", mins: 60 },
];

import { panelRoot } from "./panelChrome";
import { EmptyState } from "./EmptyState";
import { useBoard, PERMISSION_LEVELS, type Guardrails } from "../store/board";
import { GUARDRAIL_ROWS, guardrailApprovalPolicy, guardrailIdleSecs } from "./guardrailRows";
import { modelsFor } from "../store/canvasTask";

const input: React.CSSProperties = {
  width: "100%",
  background: "var(--cv-ink-fill-control)",
  border: "1px solid var(--cv-hairline)",
  borderRadius: 8,
  padding: "6px 10px",
  fontSize: "var(--cv-text-xs)",
  color: "var(--cv-ink)",
  outline: "none",
  fontFamily: "inherit",
  marginBottom: 6,
};

const label: React.CSSProperties = {
  padding: "10px 12px 4px",
};

const AGENT_COMMANDS = ["claude", "codex", "gemini", "aider", "bash"];

const select: React.CSSProperties = {
  background: "var(--cv-ink-fill-control)",
  border: "1px solid var(--cv-hairline)",
  borderRadius: 7,
  padding: "3px 6px",
  fontSize: "var(--cv-text-xxs)",
  color: "var(--cv-ink)",
  outline: "none",
  fontFamily: "inherit",
};

/** Deska-style automations: saved tasks that run an agent with guardrails —
 * an idle hang limit and a policy for gated commands (hold vs auto-deny). */
export function AutomationsPanel() {
  const onBoard = useBoard((s) => !!s.panelNodes[s.activeBoard]?.["panel-automations"]);
  const automations = useBoard((s) => s.automations);
  const workspaces = useBoard((s) => s.workspaces);
  const accounts = useBoard((s) => s.accounts);
  const createAutomation = useBoard((s) => s.createAutomation);
  const runAutomation = useBoard((s) => s.runAutomation);
  const deleteAutomation = useBoard((s) => s.deleteAutomation);
  const setAutomationEnabled = useBoard((s) => s.setAutomationEnabled);

  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("claude");
  const [permission, setPermission] = useState("auto");
  const [idleSecs, setIdleSecs] = useState("300");
  const [onApproval, setOnApproval] = useState("hold");
  const [everyMins, setEveryMins] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [accountId, setAccountId] = useState("");
  const [model, setModel] = useState("");
  const [creating, setCreating] = useState(false);
  const [guardOpen, setGuardOpen] = useState(false);
  const guardrails = useBoard((s) => s.guardrails);
  const setGuardrails = useBoard((s) => s.setGuardrails);

  const defaultIdleSecs = String(guardrailIdleSecs(guardrails.unresponsiveAfter));
  const defaultOnApproval = guardrailApprovalPolicy(guardrails.onNotAllowed);
  const wsList = Object.values(workspaces);
  const list = Object.values(automations);
  const providerAccounts = Object.values(accounts).filter((a) => a.cli === command);
  const models = modelsFor(command);
  const modelValid = !model || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(model);

  const seededDefaults = useRef(false);
  useEffect(() => {
    if (!creating) {
      seededDefaults.current = false;
      return;
    }
    if (seededDefaults.current) return;
    seededDefaults.current = true;
    setIdleSecs(defaultIdleSecs);
    setOnApproval(defaultOnApproval);
  }, [creating, defaultIdleSecs, defaultOnApproval]);

  const save = () => {
    if (!name.trim() || !prompt.trim() || !modelValid) return;
    createAutomation({
      name: name.trim(),
      prompt: prompt.trim(),
      command,
      permission,
      idle_secs: parseInt(idleSecs, 10) || 300,
      on_approval: onApproval,
      workspace_id: workspaceId || undefined,
      interval_secs: (parseInt(everyMins, 10) || 0) * 60 || undefined,
      account_id: accountId || undefined,
      model: model || undefined,
    });
    setName("");
    setPrompt("");
    setAccountId("");
    setModel("");
    setEveryMins("");
    setCreating(false);
  };

  return (
    <div
      data-panel="automations"
      style={{ ...panelRoot, padding: "12px 10px" }}
    >
      <div
        style={{
          padding: "0 12px 8px",
          display: "flex",
          justifyContent: "flex-end",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        }}
      >
        <button
          className="cv-mini-btn"
          title="automation guardrails — defaults for newly created runs"
          style={{ color: guardOpen ? "var(--cv-accent)" : "var(--cv-ink-dim)" }}
          onClick={() => setGuardOpen((g) => !g)}
        >
          ⚙
        </button>
        <button
          className="cv-mini-btn cv-canvas-jump"
          title="Show this live Automations window on the canvas"
          style={{ color: "var(--cv-ink-dim)" }}
          onClick={() => {
            if (!onBoard) useBoard.getState().openPanelNode("automations");
            useBoard.getState().requestFocus("panel-automations");
            useBoard.getState().requestNav("canvas");
          }}
        >
          {onBoard ? "Open on canvas" : "+ Add to canvas"}
        </button>
        <button
          className="cv-mini-btn"
          style={{ color: "var(--cv-accent)" }}
          onClick={() => setCreating((c) => !c)}
        >
          {creating ? "cancel" : "+ new"}
        </button>
      </div>
      <div style={{ flex: 1, overflowY: "auto" }}>
        {guardOpen && (
          <div style={{ padding: "2px 12px 10px", borderBottom: "1px solid var(--cv-hairline)", marginBottom: 6 }}>
            <div className="cv-section-label" style={{ paddingBottom: 6 }}>
              Guardrails — defaults for new automations
            </div>
            {GUARDRAIL_ROWS.map((r) => (
              <div key={r.key} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "3px 0" }}>
                <span style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", flex: 1 }}>{r.label}</span>
                <select
                  style={select}
                  value={guardrails[r.key]}
                  onChange={(e) => setGuardrails({ [r.key]: e.target.value } as Partial<Guardrails>)}
                >
                  {r.options.map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        )}
        {creating && (
          <div style={{ padding: "4px 12px 10px" }}>
            <input style={input} placeholder="name — e.g. nightly audit" value={name} onChange={(e) => setName(e.target.value)} />
            <textarea
              style={{ ...input, minHeight: 56, resize: "vertical" }}
              placeholder="prompt the agent receives on run"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
            <select style={input} aria-label="Automation agent" value={command} onChange={(e) => { setCommand(e.target.value); setModel(""); setAccountId(""); }}>
              {AGENT_COMMANDS.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            {models.length > 0 && <>
              <input
                style={input}
                list="automation-model-choices"
                aria-label="Automation model"
                placeholder="default model"
                title="Choose a suggestion or enter a model ID available on the selected account"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              <datalist id="automation-model-choices">{models.map((m) => <option key={m} value={m} />)}</datalist>
              {!modelValid && <div role="alert" style={{ fontSize: "var(--cv-text-xxs)", color: "#ff9676", marginTop: -4, marginBottom: 6 }}>Use one model ID with letters, numbers, dots, underscores or hyphens.</div>}
            </>}
            {providerAccounts.length > 0 && (
              <select style={input} aria-label="Automation sign-in" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">machine default sign-in</option>
                {providerAccounts.map((a) => (
                  <option key={a.account_id} value={a.account_id}>@{a.label}</option>
                ))}
              </select>
            )}
            {wsList.length > 0 && (
              <select style={input} value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
                <option value="">board repo</option>
                {wsList.map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            )}
            <select style={input} value={permission} onChange={(e) => setPermission(e.target.value)}>
              {PERMISSION_LEVELS.map((p) => (
                <option key={p.id} value={p.id}>{p.label} — {p.hint}</option>
              ))}
            </select>
            <input
              style={input}
              type="number"
              min={10}
              placeholder="hang limit (seconds of silence)"
              value={idleSecs}
              onChange={(e) => setIdleSecs(e.target.value)}
            />
            <select style={input} value={onApproval} onChange={(e) => setOnApproval(e.target.value)}>
              <option value="hold">on gated input: hold for me</option>
              <option value="deny">on gated input: auto-deny</option>
            </select>
            <input
              style={input}
              type="number"
              min={0}
              placeholder="repeat every N minutes (empty = manual)"
              value={everyMins}
              onChange={(e) => setEveryMins(e.target.value)}
            />
            <button
              className="cv-mini-btn"
              style={{ color: "var(--cv-done)" }}
              disabled={!name.trim() || !prompt.trim() || !modelValid}
              onClick={save}
            >
              save automation
            </button>
          </div>
        )}
        {list.length === 0 && !creating && (
          <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
            <EmptyState
              compact
              icon="automations"
              title="No automations yet"
              hint="guardrails apply to every run"
              actions={[{ label: "+ new automation", accent: true, title: "write a saved prompt from scratch", onClick: () => setCreating(true) }]}
            >
              A saved prompt that runs an agent on a schedule — or on demand — with its own guardrails.
            </EmptyState>
            <div style={{ padding: "0 12px 14px" }}>
              <div className="cv-section-label" style={{ paddingBottom: 6 }}>or start from an example</div>
              {PRESETS.map((p) => (
                <button
                  key={p.name}
                  className="cv-mini-btn"
                  style={{ display: "block", width: "100%", textAlign: "left", margin: "0 0 6px", padding: "7px 10px", fontSize: "var(--cv-text-xs)", cursor: "pointer", color: "var(--cv-ink)" }}
                  onClick={() => {
                    setName(p.name);
                    setPrompt(p.prompt);
                    setEveryMins(String(p.mins));
                    setCreating(true);
                  }}
                >
                  {p.name}
                  <span style={{ display: "block", fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-dim)", marginTop: 2 }}>{p.prompt.slice(0, 64)}…</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {list.length > 0 && <div className="cv-section-label" style={label}>Saved</div>}
        {list.map((a) => (
          <div
            key={a.id}
            style={{ padding: "9px 12px", borderRadius: 10, marginBottom: 2 }}
          >
            <div style={{ fontSize: "var(--cv-text-xs)", fontWeight: 600, color: "var(--cv-ink)" }}>{a.name}</div>
            <div
              style={{
                fontSize: "var(--cv-text-xxs)",
                color: "var(--cv-ink-dim)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={a.prompt}
            >
              {a.prompt}
            </div>
            <div style={{ fontSize: "var(--cv-text-xxs)", color: "var(--cv-ink-faint)", marginTop: 2 }}>
              {a.command}{a.model ? ` --model ${a.model}` : ""} · {a.permission} · hang {a.idle_secs}s · gated: {a.on_approval}
              {a.account_id ? ` · ${accounts[a.account_id] ? "@" + accounts[a.account_id].label : "missing account"}` : ""}
              {a.interval_secs ? ` · every ${Math.round(a.interval_secs / 60)}m` : ""}
              {a.last_run_at ? ` · ran ${a.last_run_at.slice(0, 16)}` : " · never ran"}
            </div>
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
              {a.interval_secs ? (
                <button
                  className="cv-mini-btn"
                  title={a.next_run_at ? "pause the repeating schedule" : "start the repeating schedule"}
                  style={{ color: a.next_run_at ? "var(--cv-done)" : "var(--cv-ink-faint)" }}
                  onClick={() => setAutomationEnabled(a.id, !a.next_run_at)}
                >
                  {a.next_run_at ? "schedule: on" : "schedule: off"}
                </button>
              ) : null}
              <button
                className="cv-mini-btn"
                style={{ color: "var(--cv-done)" }}
                onClick={() => runAutomation(a.id)}
              >
                run
              </button>
              <button
                className="cv-mini-btn"
                style={{ color: "var(--cv-blocked)" }}
                onClick={() => deleteAutomation(a.id)}
              >
                delete
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
