"""End-to-end smoke test of the desktop app from this checkout.

    desktop/.venv/bin/python desktop/tests/smoke.py [--server http://127.0.0.1:3000] [--out DIR]

Runs the app in its self-test mode: without --server it starts its own server on a
throwaway data folder, as an installed copy does; with --server it uses that one. The app
opens the workbench in the system web view, visits every page, checks each one drew and
that the page can reach the desktop bridge, then quits. The workbench itself is tested in
depth by `npm run ui:check`; this proves the desktop shell around it works. Exit code 0
means every check passed.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DESKTOP = Path(__file__).resolve().parent.parent


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")   # written to a file or a pipe, Windows would use a code page without → or ─
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", help="a running server; omit to test embedded mode (the app starts its own)")
    ap.add_argument("--out", default=None, help="where to keep the report (default: a temporary folder)")
    args = ap.parse_args()

    work = Path(tempfile.mkdtemp(prefix="swarm-desktop-"))
    out = Path(args.out).resolve() if args.out else work / "report"
    env = {**os.environ}
    env.setdefault("SWARM_DATA_DIR", str(work / "data"))
    cmd = [sys.executable, "-m", "swarm_desktop", "--self-test", str(out)]
    if args.server:
        cmd += ["--server", args.server]
    try:
        code = subprocess.run(cmd, cwd=DESKTOP, env=env, timeout=300).returncode
    except subprocess.TimeoutExpired:
        code = "timeout"
    try:
        result = json.loads((out / "self-test.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        result = {"ok": False, "checks": [], "error": "the app wrote no report"}
    for c in result.get("checks", []):
        print(f"{'PASS' if c['ok'] else 'FAIL'}  {c['name']}{'  — ' + c['detail'] if c.get('detail') else ''}", flush=True)
    if result.get("error"):
        print(f"FAIL  {result['error']}")
    ok = code == 0 and result.get("ok")
    print(f"\n{'passed' if ok else 'FAILED'} (exit {code})")
    if not args.out:
        shutil.rmtree(work, ignore_errors=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
