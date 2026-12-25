"""Checks a built Swarm IDE the way a user gets it.

- macOS: mounts the .dmg read-only and runs the app straight from it.
- Windows: runs the installer silently into a scratch folder, runs the installed app,
  then uninstalls it.
- --app PATH tests an app bundle or folder directly instead.

The app runs in its self-test mode: it starts its bundled server on its bundled
Node.js, opens the workbench in the system web view, visits every page and quits. The
test checks the exit code and the app's own results, that the server stopped with the
app and, on Windows, that the uninstaller leaves nothing behind. Exit code 0 means every
check passed.

    python desktop/tests/packaged.py [--app PATH] [--out DIR]
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

DIST = Path(__file__).resolve().parent.parent / "dist"
results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, bool(ok), detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'  — ' + detail if detail else ''}", flush=True)


def newest(pattern: str) -> Path:
    found = sorted(DIST.glob(pattern), key=lambda p: p.stat().st_mtime)
    if not found:
        sys.exit(f"No {pattern} in {DIST}. Build it first: npm run desktop:build")
    return found[-1]


def executable(app: Path) -> Path:
    if app.suffix == ".app":
        return app / "Contents" / "MacOS" / "Swarm IDE"
    return app / "Swarm IDE.exe" if app.is_dir() else app


def bundled(exe: Path) -> list[Path]:
    """The app's own server and Node.js. When present they win over anything installed on
    the machine, so a build missing one would still pass on a machine that has Node."""
    if sys.platform == "darwin":
        contents = exe.parent.parent
        return [contents / "Resources" / "server" / "server.js", contents / "Frameworks" / "runtime" / "node"]
    return [exe.parent / "_internal" / "server" / "server.js", exe.parent / "_internal" / "runtime" / "node.exe"]


def listening(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(1)
        return s.connect_ex(("127.0.0.1", port)) == 0


@contextlib.contextmanager
def from_dmg(work: Path):
    dmg = newest("Swarm-IDE-*-macOS-*.dmg")
    volume = work / "volume"
    volume.mkdir()
    subprocess.run(["hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", str(volume), str(dmg)],
                   check=True, stdout=subprocess.DEVNULL)
    try:
        app = volume / "Swarm IDE.app"
        check("the disk image holds the app and an Applications link",
              app.is_dir() and (volume / "Applications").is_symlink(), dmg.name)
        yield executable(app)
    finally:
        for _ in range(5):           # the volume can stay busy for a moment after the app exits
            if subprocess.run(["hdiutil", "detach", str(volume)], capture_output=True).returncode == 0:
                break
            time.sleep(2)
        else:
            subprocess.run(["hdiutil", "detach", "-force", str(volume)], capture_output=True)


@contextlib.contextmanager
def from_installer(work: Path):
    setup = newest("Swarm-IDE-*-Windows-*-Setup.exe")
    target = work / "install"
    shortcut = Path(os.environ["APPDATA"]) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Swarm IDE.lnk"
    r = subprocess.run([str(setup), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER",
                        f"/DIR={target}", f"/LOG={work / 'install.log'}"], timeout=900)
    exe = executable(target)
    check("the installer installs the app", r.returncode == 0 and exe.exists(), f"{setup.name}, exit {r.returncode}")
    check("the installer adds a Start menu shortcut", shortcut.exists())
    try:
        yield exe
    finally:
        uninstaller = target / "unins000.exe"
        if uninstaller.exists():
            subprocess.run([str(uninstaller), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], timeout=900)
            deadline = time.time() + 120          # it finishes from a copy of itself in %TEMP%
            while (target.exists() or shortcut.exists()) and time.time() < deadline:
                time.sleep(1)
            left = [str(p.relative_to(target)) for p in target.rglob("*")][:5] if target.exists() else []
            check("the uninstaller removes the app and its shortcut", not target.exists() and not shortcut.exists(),
                  f"left behind: {', '.join(left) or target}" if target.exists() else "")


def run_app(exe: Path, work: Path, out: Path) -> None:
    missing = [str(p) for p in bundled(exe) if not p.exists()]
    check("the app carries its own server and Node.js", not missing, ", ".join(missing))
    data = work / "data"
    env = {**os.environ, "SWARM_DATA_DIR": str(data)}
    env.pop("SWARM_SERVER_URL", None)
    t0 = time.time()
    try:
        code = subprocess.run([str(exe), "--self-test", str(out)], env=env, timeout=300).returncode
    except subprocess.TimeoutExpired:
        code = "timeout"
    check("the app starts its server, opens every page and quits", code == 0, f"exit {code} after {time.time() - t0:.0f}s")
    report = out / "self-test.json"
    try:
        result = json.loads(report.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        result = {"ok": False, "checks": [], "error": f"no {report}"}
    for c in result.get("checks", []):
        check(f"in the app: {c['name']}", c["ok"], c.get("detail", ""))
    if result.get("error"):
        check("the app reported no error", False, result["error"])

    log = data / ".swarm" / "logs" / "server.log"
    text = log.read_text(encoding="utf-8", errors="replace") if log.exists() else ""
    ports = re.findall(r"Open:\s+http://(?:localhost|127\.0\.0\.1):(\d+)", text)
    check("the server keeps its state and log in the data folder", bool(ports), str(log))
    if ports:
        port = int(ports[-1])
        deadline = time.time() + 10
        while listening(port) and time.time() < deadline:
            time.sleep(0.5)
        check("the server stops with the app", not listening(port), f"port {port}")
    if text and any(not ok for _, ok, _ in results):
        print("\n── server.log, last 40 lines ──\n" + "\n".join(text.splitlines()[-40:]), flush=True)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")   # written to a file or a pipe, Windows would use a code page without → or ─
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--app", help="an app bundle or folder to test directly (default: the newest .dmg or installer in desktop/dist)")
    ap.add_argument("--out", help="where to save the app's self-test report (default: a temporary folder)")
    args = ap.parse_args()

    work = Path(tempfile.mkdtemp(prefix="swarm-packaged-"))
    out = Path(args.out).resolve() if args.out else work / "report"
    out.mkdir(parents=True, exist_ok=True)
    if args.app:
        source = contextlib.nullcontext(executable(Path(args.app).resolve()))
    elif sys.platform == "darwin":
        source = from_dmg(work)
    elif sys.platform == "win32":
        source = from_installer(work)
    else:
        sys.exit("Swarm IDE is packaged for macOS and Windows only.")
    with source as exe:
        run_app(exe, work, out)
    if args.out:
        shutil.rmtree(work, ignore_errors=True)
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
