"""Runs the Swarm IDE server for the desktop app, or connects to one that is running.

Embedded mode starts the bundled Node server on loopback, or with phone access on, on
every interface (see phone.py). The port is remembered, so the page's own storage (theme,
last page, chosen agent) survives restarts: a browser keys that storage by address, port
included. From a source checkout the app shares the checkout's state and keys (the same as
`npm run dev`); an installed app keeps its state in the per-user data folder, never inside
the read-only bundle. The server also watches this process's pid, so it exits with the
app even if the app crashes.

No GUI toolkit here: the window is the system's web view (app.py), and this module is
plain subprocess and socket code, so it is the same on macOS and Windows.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

APP_NAME = "Swarm IDE"
ORG_NAME = "LaunchPixel"


# ── where things are ─────────────────────────────────────────────────────────
def bundle_root() -> Path | None:
    """Resources of a packaged app (PyInstaller), else None."""
    base = getattr(sys, "_MEIPASS", None)
    return Path(base) if base else None


def source_root() -> Path | None:
    """The repo checkout when running from source (desktop/ sits next to server.js)."""
    here = Path(__file__).resolve().parent.parent.parent
    return here if (here / "server.js").exists() and (here / "server").is_dir() else None


def server_dir() -> Path | None:
    b = bundle_root()
    if b:
        # Windows: next to the app's libraries. macOS: the bundle's Resources folder.
        for cand in (b / "server", Path(sys.executable).resolve().parent.parent / "Resources" / "server"):
            if (cand / "server.js").exists():
                return cand
    return source_root()


def app_data_location() -> Path:
    """The per-user folder the 1.x app used (Qt's AppDataLocation for LaunchPixel/Swarm IDE),
    so updating keeps every project, key and conversation."""
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / ORG_NAME / APP_NAME
    if sys.platform == "win32":
        return Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming") / ORG_NAME / APP_NAME
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / ORG_NAME / APP_NAME


def data_dir() -> Path:
    override = os.environ.get("SWARM_DATA_DIR")
    if override:
        return Path(override).expanduser()
    if bundle_root() is None and source_root() is not None:
        return source_root()          # shares state with `npm run dev`
    return app_data_location()


def node_binary() -> str | None:
    b = bundle_root()
    if b:
        for name in ("runtime/node", "runtime/node.exe"):
            if (b / name).exists():
                return str(b / name)
    # A GUI launch does not inherit the shell's PATH, so look where Node usually lives.
    found = shutil.which("node")
    if found:
        return found
    for p in ("/opt/homebrew/bin/node", "/usr/local/bin/node", str(Path.home() / ".volta/bin/node"),
              r"C:\Program Files\nodejs\node.exe"):
        if Path(p).exists():
            return p
    nvm = Path.home() / ".nvm/versions/node"
    if nvm.is_dir():
        for v in sorted(nvm.iterdir(), reverse=True):
            if (v / "bin/node").exists():
                return str(v / "bin/node")
    return None


# ── the app's own settings (a small JSON file next to the data) ─────────────────
def _store_path() -> Path:
    return data_dir() / ".swarm" / "desktop.json"


def store_get(key: str, default=None):
    try:
        return json.loads(_store_path().read_text(encoding="utf-8")).get(key, default)
    except (OSError, ValueError):
        return default


def store_set(key: str, value) -> None:
    p = _store_path()
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data[key] = value
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, p)


# ── ports ────────────────────────────────────────────────────────────────────
def _bindable(port: int, host: str) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if sys.platform != "win32":     # as Node does, so a just-closed server's port counts as free
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def pick_port(lan: bool) -> int:
    """The port used last time if it is free, else any free one. It is the same with phone access on
    and off: a browser keeps what a page remembers by address, so with another port the page that
    turned phone access on would come back empty and somewhere else."""
    host = "0.0.0.0" if lan else "127.0.0.1"
    # Up to 1.4 phones had a port of their own. A phone that was paired then still looks there.
    saved = [int(store_get(k, 0) or 0) for k in (("phonePort", "port") if lan else ("port",))]
    port = next((p for p in saved if p and _bindable(p, host)), 0) or free_port()
    store_set("port", port)
    return port


def phone_access() -> bool:
    return bool(store_get("phoneAccess", False))


def set_phone_access(on: bool) -> None:
    store_set("phoneAccess", bool(on))


# ── the server process ────────────────────────────────────────────────────────
class ServerError(RuntimeError):
    pass


class ServerManager:
    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.base_url = ""
        self.port = 0
        self.lan = False
        self.external = False
        self._tail: list[str] = []
        self._lock = threading.Lock()

    def connect_to(self, url: str, timeout: float = 8.0) -> str:
        """Use a server started elsewhere (`--server`)."""
        self.external = True
        self.base_url = url.rstrip("/")
        if not self._wait_ready(timeout):
            raise ServerError(f"No Swarm IDE server answered at {self.base_url}.")
        return self.base_url

    def start(self, timeout: float = 90.0) -> str:
        """Start the embedded server and wait until it answers. Returns its base URL."""
        sdir = server_dir()
        node = node_binary()
        if not sdir:
            raise ServerError("The Swarm IDE server files are missing from this installation.")
        if not node:
            raise ServerError("Node.js was not found. Install it from https://nodejs.org, then reopen Swarm IDE.")
        self.lan = phone_access()
        self.port = pick_port(self.lan)
        self.base_url = f"http://127.0.0.1:{self.port}"
        ddir = data_dir()
        ddir.mkdir(parents=True, exist_ok=True)

        env = dict(os.environ)
        env.update({
            "PORT": str(self.port),
            "BIND_HOST": "0.0.0.0" if self.lan else "127.0.0.1",
            "SWARM_LAUNCH_QUIET": "1",
            # Strict mode: a loopback request without the local-trust cookie is refused, so no
            # other program on this computer can use the server. launch_url() hands the window
            # the one-time link that earns the cookie.
            "SWARM_REQUIRE_LOCAL_AUTH": "1",
            "SWARM_PARENT_PID": str(os.getpid()),
        })
        # Make `claude`, git and Homebrew tools reachable from a GUI launch.
        extra = ["/opt/homebrew/bin", "/usr/local/bin", str(Path.home() / ".local/bin"), str(Path(node).parent)]
        have = env.get("PATH", "").split(os.pathsep)
        env["PATH"] = os.pathsep.join([*(p for p in extra if p not in have), *have])
        if bundle_root() is not None or os.environ.get("SWARM_DATA_DIR"):
            env["SWARM_DATA_DIR"] = str(ddir)
        models = sdir / "models"
        if models.is_dir():
            env["SWARM_MODEL_DIR"] = str(models)

        logs = ddir / ".swarm" / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        log_file = open(logs / "server.log", "a", encoding="utf-8")

        # On Windows there is no signal forwarding through the launcher, so run the server
        # directly; elsewhere the launcher sizes the Node heap to the machine.
        args = [node, "--max-old-space-size=2048", "server.js"] if sys.platform == "win32" else [node, "scripts/launch.js"]
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        self.proc = subprocess.Popen(args, cwd=str(sdir), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     stdin=subprocess.DEVNULL, creationflags=flags)

        def pump(stream, f) -> None:
            for raw in iter(stream.readline, b""):
                line = raw.decode("utf-8", "replace")
                f.write(line)
                f.flush()
                with self._lock:
                    self._tail.append(line.rstrip())
                    del self._tail[:-60]
            f.close()

        threading.Thread(target=pump, args=(self.proc.stdout, log_file), daemon=True).start()
        if not self._wait_ready(timeout):
            tail = self.tail(12)
            code = self.proc.poll()
            self.stop()
            if "EADDRINUSE" in tail:
                raise ServerError("The server could not use its port: another program has it. Try again.")
            raise ServerError(f"The server did not start{f' (exit code {code})' if code is not None else ''}.\n\n{tail}")
        return self.base_url

    def launch_url(self) -> str:
        """The address the window opens: base_url plus the per-launch secret the server wrote to
        <data>/.swarm/launch-secret (mode 600). The server swaps it for a cookie and redirects to
        the clean address. If the file cannot be read, the plain address; the page then asks the
        user to sign in. The secret is never logged or shown."""
        try:
            secret = (data_dir() / ".swarm" / "launch-secret").read_text(encoding="utf-8").strip()
        except OSError:
            return self.base_url
        return f"{self.base_url}/?launch={urllib.parse.quote(secret, safe='')}" if secret else self.base_url

    def _wait_ready(self, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.proc is not None and self.proc.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(f"{self.base_url}/api/ping", timeout=2) as r:
                    if r.status == 200:
                        return True
            except OSError:
                pass
            time.sleep(0.25)
        return False

    def tail(self, n: int = 12) -> str:
        with self._lock:
            return "\n".join(self._tail[-n:])

    def running(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def stop(self) -> None:
        """SIGTERM first, so the server closes its shells and agent runs; then make sure."""
        p = self.proc
        if p is None or p.poll() is not None:
            return
        try:
            p.terminate()
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            p.kill()
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass

    def restart(self) -> str:
        self.stop()
        return self.start()

    def log_path(self) -> Path:
        return data_dir() / ".swarm" / "logs" / "server.log"
