"""Swarm IDE desktop app: the workbench in the system's own web view.

The window is the operating system's web view (WebKit on macOS, WebView2 on Windows),
showing the same workbench as the browser. No browser engine is bundled, which is what
keeps the app small and light next to Electron-based editors, and there is one interface
to learn and to maintain. This used to be a separate Qt Widgets app that re-implemented
every view.

What only the desktop adds, the page reaches through `window.pywebview.api` (see the Api
class): a native folder picker, phone access (which restarts the server on the network),
and opening the data folder or the server log.

    python -m swarm_desktop [--server URL] [--diagnose] [--self-test DIR]
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import platform
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

import webview
from webview.menu import Menu, MenuAction, MenuSeparator

from . import __version__
from . import phone
from .server import APP_NAME, ServerError, ServerManager, bundle_root, data_dir, node_binary, server_dir, set_phone_access

BG = "#111110"   # the workbench's dark background, so the first frame does not flash white


def _page(title: str, body: str) -> str:
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
:root {{ color-scheme: light dark; }}
body {{ margin: 0; height: 100vh; display: grid; place-items: center; background: {BG}; color: #f3f2ee;
  font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }}
@media (prefers-color-scheme: light) {{ body {{ background: #f6f6f3; color: #0b0b0b; }} }}
main {{ max-width: 560px; padding: 24px; text-align: center; }}
.mark {{ width: 36px; height: 36px; border-radius: 9px; background: #8ccf2e; display: inline-grid; place-items: center; }}
h1 {{ font-size: 17px; margin: 14px 0 6px; }} p {{ color: #8f8d86; line-height: 1.5; }}
pre {{ text-align: left; white-space: pre-wrap; font: 11.5px ui-monospace, Menlo, monospace; color: #8f8d86;
  max-height: 40vh; overflow: auto; padding: 10px; border-radius: 8px; background: rgba(127,127,127,.12); }}
</style></head><body><main>
<span class="mark"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0b0d06" stroke-width="2.4"
  stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg></span>
<h1>{title}</h1>{body}</main></body></html>"""


def splash() -> str:
    return _page("Starting Swarm IDE…", "<p>Starting the local server. This takes a few seconds the first time.</p>")


def failure(reason: str) -> str:
    import html
    head, _, rest = reason.partition("\n\n")
    return _page("Swarm IDE could not start", f"<p>{html.escape(head)}</p>" + (f"<pre>{html.escape(rest)}</pre>" if rest else "")
                 + "<p>Quit and reopen Swarm IDE to try again. Help → Open Server Log shows the details.</p>")


def _reveal(path: Path) -> None:
    if sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    elif sys.platform == "win32":
        os.startfile(str(path))  # noqa: S606 — opening a folder or file the user asked for
    else:
        subprocess.Popen(["xdg-open", str(path)])


# What pywebview's own _createApi does, without `new Function`.
CREATE_API = """
window.pywebview._createApi = (functions) => {
  const p = window.pywebview;
  for (const { func } of functions) {
    p._returnValuesCallbacks[func] = {};
    p.api[func] = (...args) => new Promise((resolve, reject) => {
      const id = String(Math.random()).substring(2);
      p._checkValue(func, resolve, reject, id);
      p._jsApiCallback(func, args, id);
    });
  }
};
"""


def bridge_without_eval(window) -> None:
    """Let the page and the app talk under the page's Content-Security-Policy.

    pywebview builds the page's functions with `new Function` and returns their results through
    `eval`. The policy refuses both, and then the folder chooser, the menus and phone access do
    nothing. The web view runs a script as it is (run_js) whatever the policy says, so both
    directions use that. Relies on pywebview's internals: the version is pinned in
    requirements.txt, and the self-test calls a function through the bridge.
    """
    run = window.run_js

    def run_js(script: str, _callback=None):
        return run(CREATE_API + script if script.lstrip().startswith("window.pywebview._createApi(") else script)

    window.run_js = run_js
    window.evaluate_js = run_js


class Api:
    """Methods the page can call as `await window.pywebview.api.<name>(…)`."""

    def __init__(self, app: "DesktopApp") -> None:
        self._app = app

    def version(self) -> dict:
        return {"version": __version__, "platform": sys.platform, "external": self._app.server.external}

    def pick_folder(self) -> str | None:
        """A native folder chooser; the chosen path, or None when cancelled."""
        win = self._app.window
        picked = win.create_file_dialog(webview.FileDialog.FOLDER) if win else None
        return picked[0] if picked else None

    def phone_status(self) -> dict:
        return phone.status(self._app.server)

    def phone_blocked(self) -> bool:
        return phone.blocked(self._app.server)

    def set_phone_access(self, on: bool) -> dict:
        """Turn phone access on or off. Restarts the server (on the network, or loopback
        only) and reloads the page from it."""
        if self._app.server.external:
            return {**phone.status(self._app.server), "error": "This window uses a server started elsewhere. Start that one with npm run dev:lan."}
        set_phone_access(bool(on))
        threading.Thread(target=self._app.restart, daemon=True).start()
        return {"restarting": True}

    def open_data_folder(self) -> None:
        _reveal(data_dir())

    def open_log(self) -> None:
        log = self._app.server.log_path()
        _reveal(log if log.exists() else log.parent)


class DesktopApp:
    def __init__(self, server_url: str | None = None, self_test: Path | None = None) -> None:
        self.server = ServerManager()
        self.server_url = server_url
        self.self_test = self_test
        self.window = None
        self.exit_code = 0

    # ── lifecycle ───────────────────────────────────────────────────────────
    def boot(self) -> None:
        """Runs once the window exists: start (or reach) the server, then show the workbench."""
        try:
            self.server.connect_to(self.server_url) if self.server_url else self.server.start()
        except ServerError as e:
            self.window.load_html(failure(str(e)))
            if self.self_test:
                self._finish({"ok": False, "error": str(e)})
            return
        self.window.load_url(self.server.launch_url())
        if self.self_test:
            self._run_self_test()

    def restart(self) -> None:
        self.window.load_html(splash())
        try:
            self.server.restart()
        except ServerError as e:
            self.window.load_html(failure(str(e)))
            return
        self.window.load_url(self.server.launch_url())

    def js(self, code: str):
        try:
            return self.window.evaluate_js(code)
        except Exception:  # noqa: BLE001 — a page mid-navigation has nothing to evaluate in
            return None

    # ── menus ───────────────────────────────────────────────────────────────
    def menus(self) -> list:
        call = lambda code: (lambda: self.js(code))   # noqa: E731
        return [
            Menu("File", [
                MenuAction("New Conversation", call("window.swarmDesktop && window.swarmDesktop.newConversation()")),
                MenuAction("Open Folder…", call("window.swarmDesktop && window.swarmDesktop.openFolder()")),
            ]),
            Menu("View", [
                MenuAction("Chat", call("window.swarmDesktop && window.swarmDesktop.page('chat')")),
                MenuAction("Files", call("window.swarmDesktop && window.swarmDesktop.page('files')")),
                MenuAction("Usage", call("window.swarmDesktop && window.swarmDesktop.page('usage')")),
                MenuAction("Extensions", call("window.swarmDesktop && window.swarmDesktop.page('extensions')")),
                MenuAction("Settings", call("window.swarmDesktop && window.swarmDesktop.page('settings')")),
                MenuAction("Appearance and Themes", call("window.swarmDesktop && window.swarmDesktop.settings('appearance')")),
                MenuSeparator(),
                MenuAction("Reload", call("location.reload()")),
            ]),
            Menu("Account", [
                MenuAction("Connect a Phone…", call("window.swarmDesktop && window.swarmDesktop.settings('phone')")),
                MenuAction("API Keys", call("window.swarmDesktop && window.swarmDesktop.settings('keys')")),
                MenuAction("Claude Accounts", call("window.swarmDesktop && window.swarmDesktop.settings('claude')")),
            ]),
            Menu("Help", [
                MenuAction("Open Data Folder", lambda: _reveal(data_dir())),
                MenuAction("Open Server Log", lambda: Api(self).open_log()),
            ]),
        ]

    # ── self-test (CI, and the packaged-app check) ──────────────────────────
    def _run_self_test(self) -> None:
        """Load the workbench, visit every page and check each one drew, then quit. The
        result lands in <dir>/self-test.json; the exit code says whether it all passed."""
        checks: list[dict] = []

        def check(name: str, ok, detail: str = "") -> None:
            checks.append({"name": name, "ok": bool(ok), "detail": detail})

        deadline = time.monotonic() + 90
        ready = False
        while time.monotonic() < deadline:
            if self.js("window.__swarmReady === true") is True:
                ready = True
                break
            time.sleep(0.4)
        check("workbench booted", ready)
        if ready:
            self.js("window.__selfTestErrors = []; window.addEventListener('error', (e) => window.__selfTestErrors.push(String(e.message)));")
            pages = {
                "chat": "!!document.querySelector('#chat-input') && !document.querySelector('#assistant').hidden",
                "files": "!!document.querySelector('#file-tree')",
                "usage": "document.querySelectorAll('#u-kpis .stat').length",
                "extensions": "document.querySelectorAll('#ext-list .ext-item').length",
                "settings": "document.querySelectorAll('.settings-nav .nav-item').length",
            }
            for page, probe in pages.items():
                self.js(f"document.querySelector('.sb-nav .nav-item[data-page=\"{page}\"]').click()")
                got = None
                for _ in range(20):
                    time.sleep(0.4)
                    got = self.js(probe)
                    if got:
                        break
                check(f"{page} page drew", got, str(got))
            self.js("document.querySelector('.sb-nav .nav-item[data-page=\"chat\"]').click()")
            self.js("window.pywebview.api.version().then((v) => { window.__selfTestBridge = v.version; }); true")
            answer = None
            for _ in range(20):
                time.sleep(0.2)
                answer = self.js("window.__selfTestBridge || null")
                if answer:
                    break
            check("the page can call the app and gets an answer", answer == __version__, str(answer))
            errs = self.js("JSON.stringify(window.__selfTestErrors || [])") or "[]"
            check("no page errors", errs == "[]", errs)
            if not self.server.external:
                self._check_phone_access(check)
        check("server running", self.server.running() or self.server.external)
        self._finish({"ok": all(c["ok"] for c in checks), "checks": checks, "server": self.server.base_url,
                      "version": __version__})

    def _check_phone_access(self, check) -> None:
        """Turn phone access on as a user does, ask the server what a phone asks, turn it off again."""
        def wait(probe, seconds: float):
            deadline = time.monotonic() + seconds
            while not (got := probe()) and time.monotonic() < deadline:
                time.sleep(0.4)
            return got

        def switch(on: bool):
            self.js(f"window.pywebview.api.set_phone_access({json.dumps(on)}); true")
            return wait(lambda: self.server.lan is on and self.js("window.__swarmReady === true") is True, 90)

        def ask(path: str) -> tuple[int, str]:
            at = urllib.parse.urlsplit(address)
            c = http.client.HTTPConnection(at.hostname, at.port, timeout=5)
            try:
                c.request("GET", path)
                r = c.getresponse()
                return r.status, r.read().decode("utf-8", "replace")
            except OSError as e:
                return 0, str(e)
            finally:
                c.close()

        self.js("window.swarmDesktop.settings('phone'); true")
        check("phone access turns on", switch(True))
        address = wait(lambda: self.js("document.querySelector('.phone-card .qr svg') && document.querySelector('.phone-addr').textContent"), 10)
        if phone.lan_addresses():
            check("the page comes back to Settings → Phone with an address and a QR code", address,
                  str(address or self.js("(document.querySelector('.settings-body') || document.body).innerText.slice(0, 200)")))
        else:
            check("not tried from a phone's side: this computer is on no network", True)
        if address and bundle_root() is None and phone.blocked(self.server):
            check("not tried from a phone's side: a firewall blocks the Node.js of this checkout", True)
        elif address:
            status, text = ask("/api/ping")
            check("a phone reaches the server there", status == 200, f"{status} {text[:80]}")
            status, text = ask("/mobile/")
            check("and gets the phone page", status == 200 and "Swarm Dispatch" in text, str(status))
            status, text = ask("/api/models")
            check("and has to sign in", status == 401 and "AUTH_REQUIRED" in text, f"{status} {text[:80]}")
        check("phone access turns off", switch(False))
        if address:
            check("and then nothing answers there", ask("/api/ping")[0] == 0)

    def _finish(self, result: dict) -> None:
        self.self_test.mkdir(parents=True, exist_ok=True)
        (self.self_test / "self-test.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        self.exit_code = 0 if result.get("ok") else 1
        self.window.destroy()

    # ── run ─────────────────────────────────────────────────────────────────
    def run(self) -> int:
        self.window = webview.create_window(
            APP_NAME, html=splash(), js_api=Api(self),
            width=1360, height=860, min_size=(900, 560),
            background_color=BG, text_select=True,
        )
        bridge_without_eval(self.window)
        try:
            webview.start(self.boot, private_mode=False, storage_path=str(data_dir() / ".swarm" / "webview"),
                          menu=self.menus(), debug=bool(os.environ.get("SWARM_WEBVIEW_DEBUG")))
        finally:
            self.server.stop()
        return self.exit_code


def _dist_version(name: str) -> str | None:
    try:
        from importlib.metadata import version
        return version(name)
    except Exception:  # noqa: BLE001 — a frozen app may not carry the metadata
        return None


def diagnose() -> int:
    print(json.dumps({
        "version": __version__, "python": platform.python_version(), "pywebview": _dist_version("pywebview"),
        "machine": platform.machine(), "frozen": bundle_root() is not None,
        "server": str(server_dir()), "node": node_binary(), "data": str(data_dir()),
    }, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="swarm-ide", description="Swarm IDE desktop app")
    parser.add_argument("--server", help="use a running Swarm IDE server (e.g. http://127.0.0.1:3000) instead of starting one")
    parser.add_argument("--diagnose", action="store_true", help="print where the app finds its server, Node.js and data, then exit")
    parser.add_argument("--self-test", metavar="DIR", help=argparse.SUPPRESS)
    args, _rest = parser.parse_known_args(argv if argv is not None else sys.argv[1:])
    if args.diagnose:
        return diagnose()
    app = DesktopApp(server_url=args.server or os.environ.get("SWARM_SERVER_URL"),
                     self_test=Path(args.self_test) if args.self_test else None)
    return app.run()
