"""End-to-end smoke test: drives the real desktop app against a running server.

    QT_QPA_PLATFORM=offscreen desktop/.venv/bin/python desktop/tests/smoke.py \
        [--server http://127.0.0.1:3000] [--out /tmp/swarm-shots] [--chat]

Without --server the app starts its own server, as an installed copy does (set
SWARM_DATA_DIR to keep its state out of the checkout).

Opens every view, edits and saves a file in a throwaway project, runs a command in a real
terminal and (with --chat) sends one chat message — then checks each result. Settings
and the keychain are isolated from the user's own. Exit code 0 means every check passed.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from PySide6.QtCore import QSettings, QTimer  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", help="a running server; omit to test embedded mode (the app starts its own)")
    ap.add_argument("--out", default=None)
    ap.add_argument("--chat", action="store_true", help="also send one real chat message (spends a request)")
    ap.add_argument("--claude", action="store_true", help="also run one small Claude Code turn (uses your Claude plan)")
    ap.add_argument("--account", action="store_true",
                    help="also create a throwaway account in the server's data, save a key to it from the UI, "
                         "sign out and back in, and check the key follows the account")
    args = ap.parse_args()

    work = Path(tempfile.mkdtemp(prefix="swarm-desktop-smoke-"))
    out = Path(args.out) if args.out else work / "shots"
    out.mkdir(parents=True, exist_ok=True)
    proj_dir = work / "smoke-project"
    proj_dir.mkdir()
    (proj_dir / "hello.py").write_text("def hello():\n    return 'hi'\n")
    (proj_dir / "README.md").write_text("# Smoke project\n")

    QSettings.setDefaultFormat(QSettings.Format.IniFormat)
    QSettings.setPath(QSettings.Format.IniFormat, QSettings.Scope.UserScope, str(work / "profile"))
    os.environ["SWARM_NO_KEYRING"] = "1"
    if sys.platform == "win32":
        # Qt's offscreen platform on Windows reads fonts from this folder only; without it
        # every glyph is a box, which also skews the terminal's column count.
        os.environ.setdefault("QT_QPA_FONTDIR", os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts"))

    from swarm_desktop.app import MainWindow, apply_theme
    from swarm_desktop.chat import AssistantMessage
    from swarm_desktop.terminal import TerminalWidget

    app = QApplication(sys.argv[:1])
    app.setApplicationName("Swarm IDE Smoke")
    app.setOrganizationName("LaunchPixel")
    apply_theme(app)
    win = MainWindow(server_url=args.server)
    win.resize(1280, 820)
    win.show()
    win.start()

    results: list[tuple[str, bool, str]] = []
    state = {"pid": None, "term": None, "started": time.time()}

    def check(name: str, ok: bool, detail: str = "") -> None:
        results.append((name, bool(ok), detail))
        print(f"{'PASS' if ok else 'FAIL'}  {name}{'  — ' + detail if detail else ''}", flush=True)

    def shot(name: str) -> None:
        win.grab().save(str(out / f"{name}.png"))

    def wait(cond, then, timeout: float, what: str) -> None:
        t0 = time.time()

        def tick():
            try:
                ok = cond()
            except Exception:  # noqa: BLE001 — the condition may touch half-built state
                ok = False
            if ok:
                then()
            elif time.time() - t0 > timeout:
                check(what, False, f"timed out after {timeout:.0f}s")
                then()
            else:
                QTimer.singleShot(150, tick)
        tick()

    steps = []

    def step(fn):
        steps.append(fn)
        return fn

    def next_step():
        if steps:
            fn = steps.pop(0)
            QTimer.singleShot(200, fn)
        else:
            finish()

    @step
    def booted():
        wait(lambda: getattr(win, "_booted", False), lambda: (check("workspace boots", win._booted), shot("01-boot"), next_step()), 40, "workspace boots")

    @step
    def chat():
        if not args.chat:
            next_step()
            return
        view = win.views["chat"]
        win.show_view("chat")
        view.send("Reply with exactly one word: pong")

        def answers():
            return [w for w in view.inner.findChildren(AssistantMessage) if w.isVisible()]

        def done():
            msgs = answers()
            text = msgs[-1].text if msgs else ""
            check("chat streams an answer", "pong" in text.lower(), repr(text[:80]))
            meta = msgs[-1].meta.text() if msgs else ""
            check("chat shows token stats", " in · " in meta and " out" in meta, meta)
            shot("02-chat")
            next_step()
        wait(lambda: view.stream is None and view.current is None and answers(), done, 120, "chat streams an answer")

    @step
    def project():
        def created(d):
            state["pid"] = d["project"]["id"]
            win.state.load_projects(lambda: win.select_project(state["pid"]))
            wait(lambda: win.state.project and win.state.project["id"] == state["pid"],
                 lambda: (check("project opens", True), next_step()), 15, "project opens")
        win.api.post("/api/projects", {"folderPath": str(proj_dir), "name": "smoke-project"}).ok(created).err(
            lambda e: (check("project opens", False, str(e)), next_step()))

    @step
    def files():
        view = win.views["files"]
        win.show_view("files")
        wait(lambda: view.tree.topLevelItemCount() >= 2, lambda: open_file(view), 15, "explorer lists the project")

    def open_file(view):
        check("explorer lists the project", view.tree.topLevelItemCount() >= 2, f"{view.tree.topLevelItemCount()} items")
        view.open_file("hello.py")

        def edit():
            ed = view.tabs.currentWidget()
            cur = ed.textCursor()
            cur.movePosition(cur.MoveOperation.End)
            cur.insertText("\nprint(hello())\n")        # as typing does (setPlainText resets "modified")
            check("editor marks the file dirty", ed.document().isModified())
            view.save(ed)
            wait(lambda: "print(hello())" in (proj_dir / "hello.py").read_text() and not ed.document().isModified(),
                 lambda: (check("save writes the file", "print(hello())" in (proj_dir / "hello.py").read_text()), shot("03-files"), next_step()),
                 10, "save writes the file")
        wait(lambda: view.tabs.count() == 1, edit, 10, "file opens in the editor")

    @step
    def terminal():
        before = win.terminal.stack.count()
        win.terminal.open("shell")          # a fresh shell in the project (others may be restored ones)

        def ready():
            t = win.terminal.stack.currentWidget()
            return (win.terminal.stack.count() > before and isinstance(t, TerminalWidget) and t.ws.isValid()
                    and any(line.strip() for line in t.screen.display))

        def run():
            t = win.terminal.stack.currentWidget()
            state["term"] = t
            # The marker must not appear in the typed command itself: arithmetic in POSIX
            # shells, a caret escape in cmd.exe.
            t.send("echo swarm-4^2 & cd\r" if sys.platform == "win32" else "echo swarm-$((40+2)); pwd\r")
            # Rows joined with no separator: each is padded to the full width, so a path
            # that wraps at the right edge reads as one string again.
            screen = lambda: "".join(t.screen.display)  # noqa: E731
            in_project = lambda: proj_dir.name in screen().split("swarm-42", 1)[-1]  # noqa: E731
            shown = lambda: " | ".join(r.rstrip() for r in t.screen.display if r.strip())[-300:]  # noqa: E731
            wait(lambda: "swarm-42" in screen() and in_project(),
                 lambda: (check("terminal runs a command", "swarm-42" in screen()),
                          check("terminal starts in the project folder", in_project(), "" if in_project() else shown()),
                          shot("04-terminal"), next_step()),
                 15, "terminal runs a command")
        wait(ready, run, 20, "terminal connects")

    @step
    def claude_turn():
        if not args.claude:
            next_step()
            return
        from swarm_desktop.claude import ToolCard
        view = win.views["claude"]
        win.show_view("claude")

        def go():
            view._select(view.model, "haiku")
            view._select(view.mode, "acceptEdits")
            view.send("Create a file named hi.txt containing exactly the word hello, then reply with: done")
            wait(lambda: view.current and view.stream is None and (view.current.get("turns") or 0) >= 1, done, 240, "Claude Code turn completes")

        def done():
            hi = proj_dir / "hi.txt"
            check("Claude Code wrote the file", hi.exists() and "hello" in hi.read_text(), hi.read_text().strip() if hi.exists() else "missing")
            cards = view.inner.findChildren(ToolCard)
            check("tool calls render as cards", bool(cards), f"{len(cards)} card(s)")
            check("the turn reports its cost", "$" in view.spent.text(), view.spent.text())
            shot("05b-claude")
            sid = view.current["id"]
            view.new_session()
            win.api.delete(f"/api/claude/sessions/{sid}")
            next_step()
        wait(lambda: view.installed(), go, 15, "Claude Code is installed")

    @step
    def account():
        if not args.account:
            next_step()
            return
        from swarm_desktop.keys import AuthDialog, ProviderCard
        user, pw = f"smoke{int(time.time())}", "smoke-pass-12345"
        fake_key = "AIzaSySmokeTest" + "x" * 24

        def dialog(register: bool):
            dlg = AuthDialog(win, win.api, register=register, can_register=True)
            dlg.user.setText(user)
            dlg.pw.setText(pw)
            dlg.pw2.setText(pw)
            dlg.remember.setChecked(False)          # never touch the keychain from a test
            dlg._submit()
            return dlg

        def gemini_rows(then):
            win.api.get("/api/keys").ok(lambda d: then([r for r in (d.get("accounts") or {}).get("gemini", []) if r.get("mine")]))

        reg = dialog(True)

        def registered():
            check("create account from the app", reg.result_data is not None)
            win.auth.load()
            keys = win.views["keys"]
            win.show_view("keys")
            wait(lambda: win.auth.user and keys.findChildren(ProviderCard), type_key, 15, "keys view while signed in")

        def type_key():
            keys = win.views["keys"]
            card = next(c for c in keys.findChildren(ProviderCard) if c.p["id"] == "gemini")
            check("save button targets the account", card.save_btn.text() == "Save to account", card.save_btn.text())
            card.input.setText(fake_key)
            card._save()
            state["rows"] = None
            poll = lambda: gemini_rows(lambda rows: state.__setitem__("rows", rows))  # noqa: E731
            poll()
            wait(lambda: state["rows"] or (poll() and False), saved, 15, "key typed in the UI is saved to the account")

        def saved():
            check("key typed in the UI is saved to the account", bool(state["rows"]), f"{len(state['rows'] or [])} gemini key(s) in vault")
            shot("05a-account-keys")
            win.auth.sign_out()
            state["rows"] = None
            wait(lambda: win.auth.user is None, lambda: gemini_rows(lambda rows: (
                check("signing out unloads the account's keys", not rows), sign_back_in())), 10, "sign out")

        def sign_back_in():
            dlg = dialog(False)

            def back():
                check("sign in from the app", dlg.result_data is not None)
                win.auth.load()
                gemini_rows(lambda rows: (check("signing in loads the account's keys again", bool(rows)), cleanup(rows)))
            wait(lambda: dlg.result_data is not None, back, 15, "sign in from the app")

        def cleanup(rows):
            for r in rows:
                win.api.delete(f"/api/keys/gemini/{r['id']}")
            QTimer.singleShot(500, lambda: (win.auth.sign_out(), QTimer.singleShot(500, next_step)))

        wait(lambda: reg.result_data is not None or reg.error.isVisible(), registered, 20, "create account from the app")

    @step
    def usage():
        view = win.views["usage"]
        win.show_view("usage")
        wait(lambda: view.data is not None, lambda: (check("usage loads", view.data is not None, f"{(view.data or {}).get('totals', {}).get('completed')} requests"),
                                                     shot("05-usage"), next_step()), 15, "usage loads")

    @step
    def keys():
        view = win.views["keys"]
        win.show_view("keys")
        wait(lambda: view.doc is not None, lambda: (check("keys load", bool(view.doc and view.doc.get("providers"))), shot("06-keys"), next_step()), 15, "keys load")

    @step
    def claude():
        view = win.views["claude"]
        win.show_view("claude")
        wait(lambda: bool(view.info), lambda: (check("claude status loads", "installed" in view.info, f"installed={view.info.get('installed')}"),
                                              shot("07-claude"), next_step()), 15, "claude status loads")

    def finish():
        t = state.get("term")
        if t is not None:
            win.terminal.close_widget(t)
        if state["pid"]:
            win.api.delete(f"/api/projects/{state['pid']}")
        QTimer.singleShot(600, app.quit)

    QTimer.singleShot(180000, lambda: (check("finishes in time", False), app.quit()))
    next_step()
    app.exec()
    proc = win.server.proc
    win.server.stop()
    if not args.server:
        from PySide6.QtCore import QProcess
        check("embedded server stops with the app", proc is None or proc.state() == QProcess.ProcessState.NotRunning)
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed · screenshots in {out}")
    shutil.rmtree(proj_dir, ignore_errors=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
