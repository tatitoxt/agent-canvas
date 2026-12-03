#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || "$1" != /* || ! -f "$1" || ! -x "$1" ]]; then
  echo "Usage: $0 <absolute packaged Canvas executable>" >&2
  exit 2
fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
python3 - "$1" "$repo" <<'PY'
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

binary, repo = map(Path, sys.argv[1:])


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def inspect_board(workspace):
    canvas = workspace / ".canvas"
    database = (canvas / "board.db").resolve(strict=True)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as conn:
        canvas_id = conn.execute(
            "SELECT value FROM metadata WHERE key = 'canvas_id'"
        ).fetchone()
        note = conn.execute(
            "SELECT board_id, col, text FROM notes WHERE id = 'smoke-note'"
        ).fetchone()
        ticket = conn.execute(
            """SELECT to_node, request_id, state, failure_reason
               FROM delegations WHERE id = 'smoke-ticket'"""
        ).fetchone()
        dispatch = conn.execute(
            """SELECT edge_id, child_id FROM delegation_dispatches
               WHERE request_id = 'smoke-request'"""
        ).fetchall()
    return (
        canvas_id,
        note,
        ticket,
        dispatch,
        (canvas / "transcripts" / "smoke-agent.bin").read_bytes(),
    )


with TemporaryDirectory(prefix="canvas-package-smoke-") as directory:
    workspace = Path(directory).resolve(strict=True)
    source = workspace / "fixture board"
    destination = workspace / "restored board"
    archive = workspace / "fixture backup.tar"
    source.mkdir()
    destination.mkdir()
    subprocess.run(
        [
            "cargo", "run", "--locked", "-p", "canvasd", "--example",
            "package_smoke_fixture", "--", source,
        ],
        cwd=repo,
        check=True,
    )
    original = inspect_board(source)
    require(original[0] and original[0][0], "Fixture has no Canvas identity.")
    require(
        original[1:] == (
            ("main", "todo", "Package smoke fixture"),
            ("smoke-agent", "smoke-request", "delegated", None),
            [("smoke-ticket", "smoke-agent")],
            b"package smoke transcript\n",
        ),
        "Fixture board has unexpected contents.",
    )

    export = [binary, "--canvasctl", "export-backup", source, archive]
    subprocess.run(export, cwd=workspace, check=True, timeout=30)
    packaged = archive.read_bytes()
    repeated = subprocess.run(
        export, cwd=workspace, capture_output=True, text=True, timeout=30
    )
    require(repeated.returncode != 0, "Expected a second export to reject the existing archive.")
    require(archive.read_bytes() == packaged, "Second export modified the existing archive.")

    restore = [binary, "--canvasctl", "restore-backup", destination, archive]
    subprocess.run(restore, cwd=workspace, check=True, timeout=30)
    restored = inspect_board(destination)
    require(
        restored[0] and restored[0][0] and restored[0] != original[0],
        "Restored board did not receive a separate Canvas identity.",
    )
    require(
        restored[1:] == (
            original[1],
            ("smoke-agent", "smoke-request", "failed", "input_delivery_unconfirmed"),
            original[3],
            original[4],
        ),
        "Packaged backup restore did not preserve the expected note, ticket, and transcript.",
    )

    repeated = subprocess.run(
        restore, cwd=workspace, capture_output=True, text=True, timeout=30
    )
    require(
        repeated.returncode != 0 and "destination already has Canvas data" in repeated.stderr,
        "Expected the packaged executable to reject a second restore into the same workspace.",
    )
    require(inspect_board(destination) == restored, "Second restore modified the restored board.")
    require(inspect_board(source) == original, "Backup smoke modified the source board.")

    damaged = workspace / "truncated backup.tar"
    damaged.write_bytes(packaged[:-1])
    rejected = workspace / "rejected board"
    rejected.mkdir()
    incomplete = subprocess.run(
        [binary, "--canvasctl", "restore-backup", rejected, damaged],
        cwd=workspace, capture_output=True, text=True, timeout=30,
    )
    require(incomplete.returncode != 0, "Expected the packaged executable to reject a truncated archive.")
    require(not list(rejected.iterdir()), "Failed restore left data in the destination workspace.")

print("Verified packaged Canvas backup export, restore, no-clobber behavior, and corruption rejection.")
PY
