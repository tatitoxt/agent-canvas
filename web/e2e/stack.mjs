// Harness for e2e: boot a real canvasd against a throwaway git repo and a
// pre-built web/dist, then hand the tests its base URL + session token.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { execSync } from "node:child_process";

const STATE = resolve(import.meta.dirname, ".e2e-stack.json");
let stackProcess;
let slackServer;

export async function startStack() {
  const repo = mkdtempSync(join(tmpdir(), "canvas-e2e-repo-"));
  execSync("git init -q", { cwd: repo });
  execSync("git config user.email e2e@test", { cwd: repo });
  execSync("git config user.name e2e", { cwd: repo });
  // The throwaway repo gives deterministic, non-network GitHub panel tests.
  execSync("git remote add origin https://github.com/canvas-e2e/sample.git", { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# e2e scratch repo\n");
  writeFileSync(join(repo, "OTHER.md"), "# another file with different contents\n");
  execSync("git add -A && git commit -qm init", { cwd: repo });
  const vault = mkdtempSync(join(tmpdir(), "canvas-e2e-vault-"));
  const home = mkdtempSync(join(tmpdir(), "canvas-e2e-home-"));
  const cliBin = join(home, "bin");
  mkdirSync(cliBin, { recursive: true });
  // Fake Claude CLI for provider-session E2E. It records no credentials and
  // stays alive beyond the daemon's early-exit fallback window.
  writeFileSync(join(cliBin, "claude"), "#!/bin/sh\nprintf '%s\\n' \"$*\"\nprintf 'fake Claude session\\n'\nsleep 6\n", { mode: 0o755 });
  // Fake Codex CLI for resume UI E2E. Exposes argv in the saved PTY transcript
  // while staying alive long enough to avoid the daemon's fallback window.
  writeFileSync(join(cliBin, "codex"), "#!/bin/sh\nprintf 'fake Codex invocation: %s\\n' \"$*\"\nsleep 6\n", { mode: 0o755 });
  // Fake Gemini CLI for continuation UI E2E.
  writeFileSync(join(cliBin, "gemini"), "#!/bin/sh\nprintf 'fake Gemini invocation: %s\\n' \"$*\"\nprintf 'fake Gemini cwd: %s\\n' \"$PWD\"\nsleep 6\n", { mode: 0o755 });
  // Fake Amp CLI stays alive long enough for review-action E2E input.
  writeFileSync(join(cliBin, "amp"), "#!/bin/sh\nprintf 'fake Amp session\\n'\nif [ \"$1\" = --fixture-preview ]; then printf 'Local: %s\\n' \"$2\"; exec cat; fi\nsleep 30\n", { mode: 0o755 });
  // Minimal structured ACP fixture. It speaks newline-delimited JSON-RPC on
  // stdio, so E2E exercises the real SDK/runtime/control-plane path rather
  // than seeding thread rows directly.
  writeFileSync(join(cliBin, "acp-fixture"), [
    "#!/usr/bin/env python3",
    "import json, sys",
    "pending_prompt = None",
    "permission_request = None",
    "def send(value):",
    "    sys.stdout.write(json.dumps(value) + '\\n')",
    "    sys.stdout.flush()",
    "def finish_prompt(text):",
    "    global pending_prompt",
    "    send({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':'fixture-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}})",
    "    send({'jsonrpc':'2.0','id':pending_prompt,'result':{'stopReason':'end_turn'}})",
    "    pending_prompt = None",
    "for line in sys.stdin:",
    "    msg = json.loads(line)",
    "    method = msg.get('method')",
    "    if method == 'initialize':",
    "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'protocolVersion':1,'agentCapabilities':{}}})",
    "    elif method == 'session/new':",
    "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'sessionId':'fixture-session'}})",
    "    elif method == 'session/prompt':",
    "        if 'permission' in json.dumps(msg):",
    "            pending_prompt = msg['id']",
    "            permission_request = 9001",
    "            send({'jsonrpc':'2.0','id':permission_request,'method':'session/request_permission','params':{'sessionId':'fixture-session','toolCall':{'toolCallId':'fixture-tool','title':'Run destructive cleanup','kind':'execute','status':'pending','rawInput':{'command':'rm -rf build-cache'},'locations':[{'path':'/tmp/build-cache'}]},'options':[{'optionId':'fixture-allow-once','name':'Allow once','kind':'allow_once'},{'optionId':'fixture-allow-always','name':'Always allow','kind':'allow_always'},{'optionId':'fixture-reject-once','name':'Reject once','kind':'reject_once'},{'optionId':'fixture-reject-always','name':'Always reject','kind':'reject_always'}]}})",
    "        else:",
    "            pending_prompt = msg['id']",
    "            finish_prompt('structured fixture answer')",
    "    elif method is None and msg.get('id') == permission_request:",
    "        outcome = msg.get('result', {}).get('outcome', {})",
    "        option = outcome.get('optionId', '')",
    "        if outcome.get('outcome') == 'cancelled':",
    "            finish_prompt('permission cancelled')",
    "        elif outcome.get('outcome') == 'selected' and 'allow' in option:",
    "            finish_prompt('permission allowed')",
    "        else:",
    "            finish_prompt('permission rejected')",
    "        permission_request = None",
    "",
  ].join("\n"), { mode: 0o755 });
  // ACP fixture with durable cross-process session/fork support. It is
  // intentionally separate from the simpler fixture so fallback behavior
  // remains covered by providers without the capability.
  writeFileSync(join(cliBin, "acp-exact-fixture"), [
    "#!/usr/bin/env python3",
    "import json, sys",
    "from pathlib import Path",
    "state_path = Path(__file__).with_name('acp-exact-fork-state.json')",
    "def load_state():",
    "    if state_path.exists():",
    "        return json.loads(state_path.read_text())",
    "    return {'next': 1, 'sessions': {}}",
    "def save_state(state):",
    "    state_path.write_text(json.dumps(state))",
    "def send(value):",
    "    sys.stdout.write(json.dumps(value) + '\\n')",
    "    sys.stdout.flush()",
    "def prompt_text(params):",
    "    return ''.join(block.get('text', '') for block in params.get('prompt', []) if isinstance(block, dict) and block.get('type') == 'text')",
    "for line in sys.stdin:",
    "    msg = json.loads(line)",
    "    method = msg.get('method')",
    "    params = msg.get('params', {})",
    "    if method == 'initialize':",
    "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'protocolVersion':1,'agentCapabilities':{'loadSession':True,'sessionCapabilities':{'resume':{},'fork':{}}}}})",
    "    elif method == 'session/new':",
    "        state = load_state()",
    "        session_id = 'exact-source-' + str(state['next'])",
    "        state['next'] += 1",
    "        state['sessions'][session_id] = []",
    "        save_state(state)",
    "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'sessionId':session_id}})",
    "    elif method == 'session/fork':",
    "        source = params.get('sessionId', '')",
    "        state = load_state()",
    "        if source not in state['sessions']:",
    "            send({'jsonrpc':'2.0','id':msg['id'],'error':{'code':-32602,'message':'missing source session'}})",
    "            continue",
    "        forked = 'exact-fork-' + str(state['next'])",
    "        state['next'] += 1",
    "        state['sessions'][forked] = list(state['sessions'][source])",
    "        save_state(state)",
    "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'sessionId':forked}})",
    "    elif method in ('session/resume', 'session/load'):",
    "        session_id = params.get('sessionId', '')",
    "        state = load_state()",
    "        if session_id not in state['sessions']:",
    "            send({'jsonrpc':'2.0','id':msg['id'],'error':{'code':-32602,'message':'missing resumed session'}})",
    "        else:",
    "            send({'jsonrpc':'2.0','id':msg['id'],'result':{}})",
    "    elif method == 'session/prompt':",
    "        session_id = params.get('sessionId', '')",
    "        text = prompt_text(params)",
    "        state = load_state()",
    "        history = state['sessions'].setdefault(session_id, [])",
    "        copied_original = any('exact browser seed question' in item for item in history)",
    "        history.append(text)",
    "        save_state(state)",
    "        if session_id.startswith('exact-fork-') and copied_original:",
    "            reply = 'exact history visible: exact browser seed question'",
    "        else:",
    "            reply = 'fixture reply: ' + text",
    "        send({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':session_id,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':reply}}}})",
    "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'stopReason':'end_turn'}})",
    "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(vault, "Canvas E2E note.md"), "# Canvas E2E note\n\nOriginal vault text.\n");
  // Keep the daemon's persistent state and Vault allowlist out of the real
  // user profile. Each run starts with no restored sessions or user settings.
  const arDir = join(home, ".config", "canvas");
  mkdirSync(arDir, { recursive: true });
  const arFile = join(arDir, "allowed-roots");
  writeFileSync(arFile, vault + "\n");

  slackServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.setHeader("x-oauth-scopes", "chat:write");
      if (req.url === "/auth.test") {
        res.end(JSON.stringify({ ok: true, team: "Canvas E2E", team_id: "TE2E12345", user_id: "UE2E12345", bot_id: "BE2E12345" }));
        return;
      }
      if (req.url === "/chat.postMessage") {
        try {
          const payload = JSON.parse(body || "{}");
          res.end(JSON.stringify({ ok: true, channel: payload.channel, ts: "1700000000.000100" }));
        } catch {
          res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
        }
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
    });
  });
  await new Promise((resolveListen, rejectListen) => {
    slackServer.once("error", rejectListen);
    slackServer.listen(0, "127.0.0.1", resolveListen);
  });
  const slackPort = slackServer.address().port;

  const bin = resolve(import.meta.dirname, "../../target/debug/canvasd");
  if (!existsSync(bin)) throw new Error("canvasd binary missing — run `cargo build -p canvasd` first");
  const dist = resolve(import.meta.dirname, "../dist");
  if (!existsSync(join(dist, "index.html"))) throw new Error("web/dist missing — run `npx vite build` in web/ first");

  const proc = spawn(bin, [], {
    env: {
      ...process.env,
      HOME: home,
      PATH: `${cliBin}${delimiter}${process.env.PATH ?? ""}`,
      XDG_CONFIG_HOME: join(home, ".config"),
      CANVAS_REPO: repo,
      // Let the daemon bind an OS-assigned ephemeral port. It prints the
      // actual port after binding, avoiding a probe-then-bind race.
      CANVASD_PORT: "0",
      CANVASD_HOST: "127.0.0.1",
      CANVASD_WEB_DIR: dist,
      CANVASD_SLACK_API_BASE: `http://127.0.0.1:${slackPort}`,
      CANVASD_CONNECTOR_SECRET_BACKEND: "file",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  stackProcess = proc;
  const { port, token } = await new Promise((res, rej) => {
    let buf = "";
    let boundPort = 0;
    let sessionToken = "";
    const timer = setTimeout(() => rej(new Error(`canvasd never printed its token; got: ${buf}`)), 20_000);
    proc.stdout.on("data", (d) => {
      buf += d.toString();
      const portMatch = buf.match(/CANVASD_PORT=(\d+)/);
      const tokenMatch = buf.match(/CANVASD_TOKEN=([0-9a-f]+)/);
      if (portMatch) boundPort = Number(portMatch[1]);
      if (tokenMatch) sessionToken = tokenMatch[1];
      if (boundPort > 0 && sessionToken) {
        clearTimeout(timer);
        res({ port: boundPort, token: sessionToken });
      }
    });
    proc.on("exit", () => { clearTimeout(timer); rej(new Error(`canvasd exited early; got: ${buf}`)); });
  });
  // The token is the daemon's only credential — keep it owner-only.
  writeFileSync(STATE, JSON.stringify({ port, token, repo, vault, home, slackPort, pid: proc.pid }), { mode: 0o600 });
  proc.unref();
  return { port, token, repo, vault };
}

export async function stopStack() {
  try {
    const { pid, repo, vault, home } = JSON.parse(readFileSync(STATE, "utf8"));
    const proc = stackProcess;
    if (proc && proc.exitCode === null) {
      const exited = new Promise((resolveExit) => proc.once("exit", resolveExit));
      if (!proc.killed) proc.kill("SIGTERM");
      let timer;
      try {
        await Promise.race([
          exited,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`canvasd process ${pid} did not stop after SIGTERM`)),
              5_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      try { process.kill(pid, "SIGTERM"); } catch { /* process already exited */ }
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
          await new Promise((resolveWait) => setTimeout(resolveWait, 50));
        } catch {
          break;
        }
      }
      try {
        process.kill(pid, 0);
        throw new Error(`canvasd process ${pid} did not stop after SIGTERM`);
      } catch (error) {
        if (error?.message?.includes("did not stop")) throw error;
      }
    }
    for (const path of [repo, vault, home]) if (path) rmSync(path, { recursive: true, force: true });
    rmSync(STATE, { force: true });
    stackProcess = undefined;
    if (slackServer) {
      await new Promise((resolveClose) => slackServer.close(resolveClose));
      slackServer = undefined;
    }
  } catch (error) {
    if (existsSync(STATE)) throw error;
  }
}

export function stackInfo() {
  return JSON.parse(readFileSync(STATE, "utf8"));
}
