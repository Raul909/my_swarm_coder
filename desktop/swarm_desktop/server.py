"""Runs the Swarm IDE server for the desktop app, or connects to one that is running.

Embedded mode starts the bundled Node server on a free loopback port, or with phone
access on, on every interface at a fixed port (see phone.py). Running from a
source checkout it shares the checkout's state and keys (the same as `npm run dev`); an
installed app keeps its state in the per-user data folder, never inside the read-only
bundle. The server also watches this process's pid, so it exits with the app even if
the app crashes.
"""

from __future__ import annotations

import os
import shutil
import socket
import sys
from pathlib import Path

from PySide6.QtCore import QObject, QProcess, QProcessEnvironment, QSettings, QStandardPaths, QTimer, QUrl, Signal
from PySide6.QtNetwork import QNetworkAccessManager, QNetworkRequest

APP_NAME = "Swarm IDE"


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
        # Windows/Linux: next to the app's libraries. macOS: the bundle's Resources folder.
        for cand in (b / "server", Path(sys.executable).resolve().parent.parent / "Resources" / "server"):
            if (cand / "server.js").exists():
                return cand
    return source_root()


def data_dir() -> Path:
    override = os.environ.get("SWARM_DATA_DIR")
    if override:
        return Path(override).expanduser()
    if bundle_root() is None and source_root() is not None:
        return source_root()          # shares state with `npm run dev`
    base = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.AppDataLocation)
    return Path(base or Path.home() / f".{APP_NAME.replace(' ', '').lower()}")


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
        versions = sorted(nvm.iterdir(), reverse=True)
        for v in versions:
            if (v / "bin/node").exists():
                return str(v / "bin/node")
    return None


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ── phone access ─────────────────────────────────────────────────────────────
# Off by default: the server listens on loopback only. On, it listens on every interface
# so phones on the same network can reach /mobile/, on a fixed port so a paired phone
# keeps working across launches. The server makes every such request sign in.
PHONE_PORT = 3000


def phone_access() -> bool:
    return QSettings().value("phone/enabled", False, type=bool)


def set_phone_access(on: bool) -> None:
    QSettings().setValue("phone/enabled", bool(on))


def _bindable(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if sys.platform != "win32":     # as Node does, so a just-closed server's port counts as free
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("0.0.0.0", port))
            return True
        except OSError:
            return False


def phone_port() -> int:
    """The port phones use: the one used before, else 3000, else any free one (remembered)."""
    saved = QSettings().value("phone/port", 0, type=int)
    for p in (saved, PHONE_PORT):
        if p and _bindable(p):
            break
    else:
        p = free_port()
    QSettings().setValue("phone/port", p)
    return p


class ServerManager(QObject):
    ready = Signal(str)        # base URL
    failed = Signal(str)       # reason
    log = Signal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.proc: QProcess | None = None
        self.base_url = ""
        self.port = 0
        self.lan = False            # listening for phones (phone access) — embedded server only
        self._nam = QNetworkAccessManager(self)
        self._tries = 0
        self._log_tail: list[str] = []
        self._log_file = None

    # ── connect to an existing server ───────────────────────────────────────
    def connect_to(self, url: str) -> None:
        self.base_url = url.rstrip("/")
        self._tries = 0
        self._poll(external=True)

    # ── embedded ────────────────────────────────────────────────────────────
    def start(self) -> None:
        sdir = server_dir()
        node = node_binary()
        if not sdir:
            self.failed.emit("The Swarm IDE server files are missing from this installation.")
            return
        if not node:
            self.failed.emit("Node.js was not found. Install it from https://nodejs.org (or `brew install node`), then reopen Swarm IDE.")
            return
        self.lan = phone_access()
        port = self.port = phone_port() if self.lan else free_port()
        self.base_url = f"http://127.0.0.1:{port}"
        ddir = data_dir()
        ddir.mkdir(parents=True, exist_ok=True)

        env = QProcessEnvironment.systemEnvironment()
        env.insert("PORT", str(port))
        env.insert("BIND_HOST", "0.0.0.0" if self.lan else "127.0.0.1")
        env.insert("SWARM_LAUNCH_QUIET", "1")
        env.insert("SWARM_PARENT_PID", str(os.getpid()))
        # Make `claude`, git and Homebrew tools reachable from a GUI launch.
        path = env.value("PATH", "")
        extra = ["/opt/homebrew/bin", "/usr/local/bin", str(Path.home() / ".local/bin"), str(Path(node).parent)]
        env.insert("PATH", os.pathsep.join([*(p for p in extra if p not in path.split(os.pathsep)), path]))
        if bundle_root() is not None or os.environ.get("SWARM_DATA_DIR"):
            env.insert("SWARM_DATA_DIR", str(ddir))
        models = sdir / "models"
        if models.is_dir():
            env.insert("SWARM_MODEL_DIR", str(models))

        logs = ddir / ".swarm" / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        self._log_file = open(logs / "server.log", "a", encoding="utf-8")

        self.proc = QProcess(self)
        self.proc.setProcessEnvironment(env)
        self.proc.setWorkingDirectory(str(sdir))
        self.proc.setProcessChannelMode(QProcess.ProcessChannelMode.MergedChannels)
        self.proc.readyReadStandardOutput.connect(self._on_output)
        self.proc.finished.connect(self._on_exit)
        # On Windows there is no signal forwarding through the launcher, so run the
        # server directly; elsewhere the launcher sizes the Node heap to the machine.
        entry = "server.js" if sys.platform == "win32" else "scripts/launch.js"
        args = ["--max-old-space-size=2048", entry] if sys.platform == "win32" else [entry]
        self.log.emit(f"Starting server: {node} {' '.join(args)} (data: {ddir})")
        self.proc.start(node, args)
        self._tries = 0
        QTimer.singleShot(400, self._poll)

    def _on_output(self) -> None:
        if not self.proc:
            return
        text = bytes(self.proc.readAllStandardOutput().data()).decode("utf-8", "replace")
        if self._log_file:
            self._log_file.write(text)
            self._log_file.flush()
        for line in text.splitlines():
            self._log_tail.append(line)
        self._log_tail = self._log_tail[-60:]
        self.log.emit(text)

    def _on_exit(self, code, status) -> None:
        # stop() disconnects this handler first, so any exit that lands here is a failure:
        # before ready it never came up, after ready it crashed.
        tail = "\n".join(self._log_tail[-12:])
        if "EADDRINUSE" in tail:
            self.failed.emit("The server could not bind its port — another process is using it. Try again.")
        else:
            self.failed.emit(f"The server stopped (exit code {code}).\n\n{tail}")

    def _poll(self, external: bool = False) -> None:
        self._tries += 1
        req = QNetworkRequest(QUrl(f"{self.base_url}/api/ping"))
        req.setTransferTimeout(2000)
        reply = self._nam.get(req)

        def done() -> None:
            status = reply.attribute(QNetworkRequest.Attribute.HttpStatusCodeAttribute) or 0
            reply.deleteLater()
            if status == 200:
                self._tries = -1          # ready: later exits are reported as crashes
                self.ready.emit(self.base_url)
            elif self._tries > (8 if external else 150):
                self.failed.emit(f"No Swarm IDE server answered at {self.base_url}.")
            elif not external and self.proc and self.proc.state() == QProcess.ProcessState.NotRunning:
                return                     # _on_exit reports it
            else:
                QTimer.singleShot(250 if not external else 600, lambda: self._poll(external))

        reply.finished.connect(done)

    def stop(self) -> None:
        if not self.proc or self.proc.state() == QProcess.ProcessState.NotRunning:
            return
        self._tries = 0  # an exit now is expected
        self.proc.finished.disconnect(self._on_exit)
        self.proc.terminate()                       # SIGTERM → server closes shells + Claude runs
        if not self.proc.waitForFinished(4000):
            self.proc.kill()
            self.proc.waitForFinished(2000)
        if self._log_file:
            self._log_file.close()
            self._log_file = None

    def log_path(self) -> Path:
        return data_dir() / ".swarm" / "logs" / "server.log"
