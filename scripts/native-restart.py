"""macOS process restart check. Run after building web/dist and staging the
macOS supervisor as in CI. Uses a hidden debug window and a disposable HOME.
"""
import json
import os
from pathlib import Path
import queue
import subprocess as sp
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "src-tauri/target/restart-check/debug/canvas-app"


def wait_file(path):
    for _ in range(200):
        if path.exists() and path.stat().st_size:
            return path.read_text().strip()
        time.sleep(0.1)
    raise RuntimeError(f"No signal from shell for {path.name}")


def boot(env):
    proc = sp.Popen(
        [APP], cwd=env["CANVAS_REPO"], env=dict(env, CANVAS_PRINT_CONTROL_TOKEN="1"),
        stdout=sp.PIPE, stderr=sp.STDOUT, text=True,
    )
    control = queue.Queue()

    def read():
        for line in proc.stdout:
            if line.startswith("CANVAS_CONTROL_"):
                control.put(line.strip().split("=", 1))

    threading.Thread(target=read, daemon=True).start()
    try:
        fields = dict(control.get(timeout=20) for _ in range(2))
        cli_env = dict(env, CANVAS_PORT=fields["CANVAS_CONTROL_PORT"],
                       CANVAS_TOKEN=fields["CANVAS_CONTROL_TOKEN"])
    except Exception:
        proc.terminate()
        proc.wait(timeout=10)
        raise

    def ctl(*args):
        return sp.check_output(
            [APP, "--canvasctl", *args], env=cli_env, cwd=env["CANVAS_REPO"],
            text=True, timeout=12,
        ).strip()

    return proc, ctl


def verify(root):
    repo = root / "repo"
    repo.mkdir()
    env = dict(PATH="/usr/bin:/bin:/usr/sbin:/sbin", HOME=str(root),
               SHELL="/bin/sh", CANVAS_REPO=str(repo), LANG="en_US.UTF-8")
    sp.run(["git", "init", "-q"], cwd=repo, env=env, check=True)
    sp.run(["git", "-c", "user.name=Check", "-c", "user.email=check@example.invalid",
            "commit", "-q", "--allow-empty", "-m", "init"], cwd=repo, env=env, check=True)
    probe = root / "probe.sh"
    probe.write_text(f"""#!/bin/sh
set -eu
echo $$ > {root}/before.tmp
mv {root}/before.tmp {root}/before
i=0
while [ ! -e {root}/resume ]; do
    i=$((i+1))
    [ "$i" -lt 600 ] || exit 1
    sleep 0.1
done
echo $$ > {root}/after
canvasctl agents > {root}/agents
echo done > {root}/finished
""")
    proc, ctl = boot(env)
    try:
        reply = ctl("spawn", "--name", "RestartProbe", "--cmd", f"sh {probe}")
        ident = reply.split()[-1]
        old = wait_file(root / "before")
        if ident not in ctl("agents"):
            raise RuntimeError("Missing agent before restart")
        proc.terminate()
        proc.wait(timeout=10)
        os.kill(int(old), 0)
        proc, ctl = boot(env)
        if ident not in ctl("agents"):
            raise RuntimeError("Agent absent after restart")
        (root / "resume").touch()
        wait_file(root / "finished")
        if wait_file(root / "after") != old or ident not in wait_file(root / "agents"):
            raise RuntimeError("Shell or agent identity changed")
        print("PASS same shell PID and agent identity, in-PTY canvasctl reached restarted app")
    finally:
        (root / "resume").touch()
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)


if __name__ == "__main__":
    if sys.platform != "darwin":
        sys.exit("Requires macOS")
    config = {"identifier": "com.canvas.restartcheck", "app": {"windows": [
        {"title": "Canvas verification", "visible": False, "focus": False,
         "width": 1280, "height": 900}
    ]}}
    sp.run(["cargo", "build", "--locked", "--manifest-path", "src-tauri/Cargo.toml"],
           env=dict(os.environ, TAURI_CONFIG=json.dumps(config), CARGO_PROFILE_DEV_DEBUG="0",
                    CARGO_INCREMENTAL="0", CARGO_TARGET_DIR=str(APP.parents[1])),
           cwd=ROOT, check=True)
    with tempfile.TemporaryDirectory(dir="/private/tmp") as directory:
        verify(Path(directory))
