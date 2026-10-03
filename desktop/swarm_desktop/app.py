"""Swarm IDE desktop: a native window around the Swarm IDE server.

The app starts the bundled server on a private loopback port (or connects to one given
with --server), then drives it over the same HTTP/SSE/WebSocket API as the web UI:
chat, Claude Code, a real terminal, files, usage and API keys."""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from PySide6.QtCore import QObject, QSettings, Qt, QTimer, QUrl, Signal
from PySide6.QtGui import QAction, QActionGroup, QDesktopServices, QGuiApplication, QIcon, QKeySequence, QPixmap
from PySide6.QtWidgets import (QApplication, QButtonGroup, QFileDialog, QFrame, QHBoxLayout, QMainWindow, QMenu,
                               QMessageBox, QPushButton, QSplitter, QStackedWidget, QToolButton, QVBoxLayout, QWidget)

from . import __version__, theme
from .api import Api
from .chat import ChatView
from .claude import ClaudeView
from .files import FilesView
from .icons import app_icon_image, icon
from .keys import Auth, KeysView
from .phone import PhoneDialog, lan_addresses
from .server import APP_NAME, ServerManager, data_dir
from .terminal import TerminalPanel
from .usage import UsageView
from .widgets import ElidedLabel, ToastHost, button, fmt_int, fmt_num, fmt_pct, hbox, label, vbox

# The physical Control key: Qt calls it Meta on macOS, where Ctrl means Cmd (and Cmd+` cycles windows).
TERMINAL_KEY = "Meta+`" if sys.platform == "darwin" else "Ctrl+`"

VIEWS = [("chat", "chat", "Chat", "Ctrl+1"), ("claude", "bot", "Claude Code", "Ctrl+2"), ("files", "files", "Files", "Ctrl+3"),
         ("usage", "chart", "Usage", "Ctrl+4"), ("keys", "key", "API keys", "Ctrl+5")]


class AppState(QObject):
    """The open project and the global conversation, shared by every view."""

    project_changed = Signal()
    projects_changed = Signal()

    def __init__(self, api: Api):
        super().__init__()
        self.api = api
        self.settings = QSettings()
        self.projects: list[dict] = []
        self.project: dict | None = None
        self.session_id: str | None = self.settings.value("state/session") or None

    def load_projects(self, then=None) -> None:
        def got(d):
            self.projects = d.get("projects", [])
            saved = self.settings.value("state/project")
            if self.project is None and saved:
                self.project = next((p for p in self.projects if p["id"] == saved), None)
            elif self.project and not any(p["id"] == self.project["id"] for p in self.projects):
                self.project = None
            self.projects_changed.emit()
            if then:
                then()
        self.api.get("/api/projects").ok(got).err(lambda e: then and then())

    def select(self, pid: str | None) -> None:
        self.project = next((p for p in self.projects if p["id"] == pid), None) if pid else None
        self.settings.setValue("state/project", self.project["id"] if self.project else "")
        self.project_changed.emit()

    def ensure_session(self, then=None) -> None:
        def fresh():
            self.api.post("/api/session", {"mode": "simple", "model": "auto"}).ok(
                lambda d: (self.set_session(d["session"]["id"]), then and then())).err(lambda e: then and then())
        if self.session_id:
            self.api.get(f"/api/session/{self.session_id}").ok(lambda d: then and then()).err(lambda e: fresh())
        else:
            fresh()

    def set_session(self, sid: str) -> None:
        self.session_id = sid
        self.settings.setValue("state/session", sid)


class Splash(QWidget):
    retry = Signal()

    def __init__(self):
        super().__init__()
        logo = label()
        logo.setPixmap(QPixmap.fromImage(app_icon_image(96)))
        logo.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.title = label("Starting Swarm IDE…", "H2")
        self.title.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.detail = label("", "Muted", wrap=True, selectable=True)
        self.detail.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.detail.setMaximumWidth(620)
        self.retry_btn = button("Try again", "primary", "refresh", on=self.retry.emit)
        self.log_btn = button("Open server log", "", "file", on=lambda: QDesktopServices.openUrl(QUrl.fromLocalFile(str(data_dir() / ".swarm" / "logs" / "server.log"))))
        self.retry_btn.hide()
        self.log_btn.hide()
        self.setLayout(vbox("stretch", logo, self.title, hbox("stretch", self.detail, "stretch"), hbox("stretch", self.retry_btn, self.log_btn, "stretch"), "stretch", spacing=14))

    def busy(self, text: str) -> None:
        self.title.setText(text)
        self.detail.setText("")
        self.retry_btn.hide()
        self.log_btn.hide()

    def failed(self, reason: str) -> None:
        self.title.setText("Swarm IDE could not start")
        self.detail.setText(reason.strip()[-1500:])
        self.retry_btn.show()
        self.log_btn.show()


class MainWindow(QMainWindow):
    def __init__(self, server_url: str | None = None):
        super().__init__()
        self.settings = QSettings()
        self.server_url = server_url
        self.server = ServerManager(self)
        self.server.ready.connect(self._server_ready)
        self.server.failed.connect(self._server_failed)
        self.api: Api | None = None
        self.views: dict[str, QWidget] = {}
        self._auth_prompting = False
        self._closing = False

        self.setWindowTitle(APP_NAME)
        self.setWindowIcon(QIcon(QPixmap.fromImage(app_icon_image(256))))
        self.setMinimumSize(900, 600)
        self.root = QStackedWidget()
        self.splash = Splash()
        self.splash.retry.connect(self.start)
        self.root.addWidget(self.splash)
        self.setCentralWidget(self.root)
        self.toasts = ToastHost(self)
        geo = self.settings.value("window/geometry")
        if geo is not None:
            self.restoreGeometry(geo)
        else:
            screen = QGuiApplication.primaryScreen().availableGeometry()
            self.resize(min(1440, int(screen.width() * 0.86)), min(920, int(screen.height() * 0.86)))

    # ── startup ─────────────────────────────────────────────────────────────
    def start(self) -> None:
        if self.server_url:
            self.splash.busy(f"Connecting to {self.server_url}…")
            self.server.connect_to(self.server_url)
        else:
            self.splash.busy("Starting Swarm IDE…")
            self.server.start()

    def _server_failed(self, reason: str) -> None:
        if self._closing:
            return
        if self.api is None:
            self.splash.failed(reason)
            self.root.setCurrentWidget(self.splash)
        else:
            # The server died under a running workbench: say so plainly and offer a restart.
            self.status_dot.setPixmap(icon("alert", theme.current().critical, 12).pixmap(12, 12))
            self.status_text.setText("Server stopped")
            r = QMessageBox.critical(self, "The Swarm IDE server stopped", reason[-1200:],
                                     QMessageBox.StandardButton.Retry | QMessageBox.StandardButton.Close)
            if r == QMessageBox.StandardButton.Retry:
                self.status_text.setText("Restarting…")
                self.server.start()

    def _server_ready(self, url: str) -> None:
        if self.api is not None:
            # A restart: same window, new port.
            self.api.base = url
            self.status_dot.setPixmap(icon("check", theme.current().good, 12).pixmap(12, 12))
            self.status_text.setText(self._server_label(url))
            self._paint_phone()
            self.toast("Server restarted", "good")
            return
        self.api = Api(url, keyring_account="embedded" if not self.server_url else url)
        self.api.auth_required.connect(self._auth_required)
        self.auth = Auth(self.api, lambda: self)
        self.auth.toast.connect(self.toast)
        self.state = AppState(self.api)
        self._build()
        self.status_text.setText(self._server_label(url))
        self.splash.busy("Loading your workspace…")
        self.auth.load(self._after_auth)

    def _server_label(self, url: str) -> str:
        return f"{'Embedded server' if not self.server_url else 'Server'} · {url.replace('http://', '')}"

    def restart_server(self) -> None:
        """Restart the embedded server (phone access changed). The window stays; when the
        server is back, _server_ready points the API at its new address."""
        self.status_text.setText("Restarting…")
        self.server.stop()
        self.server.start()

    def open_phone(self) -> None:
        PhoneDialog(self).exec()

    def _paint_phone(self) -> None:
        on = self.server.lan and not self.server_url
        self.phone_chip.setVisible(on)
        if on:
            ip = (lan_addresses() or ["no network"])[0]
            self.phone_chip.setText(f"Phones · {ip}:{self.server.port}")
            self.phone_chip.setToolTip("Phones on this network can connect (they have to sign in). Click to show the QR code.")

    def _after_auth(self, status: dict) -> None:
        if status.get("requireLogin") and not status.get("user"):
            self.splash.busy("Sign in to continue")
            if not self.auth.sign_in():
                self.splash.failed("Signing in is required on this server. Use Try again to sign in.")
                self.splash.retry.disconnect()
                self.splash.retry.connect(lambda: self.auth.load(self._after_auth))
                return
            return            # auth.load → changed → _auth_changed continues
        self._boot_workspace()

    def _boot_workspace(self) -> None:
        if getattr(self, "_booted", False):
            return
        self._booted = True
        self.root.setCurrentWidget(self.workbench)
        self.state.load_projects(lambda: (self._paint_project(), self.views["chat"].load_chats(), self.views["files"].load_tree(),
                                          self.views["claude"].load()))
        self.state.ensure_session(lambda: None if self.state.project else self.views["chat"].load_chats())
        self.views["chat"].load_models()
        self.views["keys"].refresh()
        self._refresh_usage_chip()
        self._poll_runtime()
        self.terminal.restore(show=self.settings.value("layout/terminal", False, type=bool))
        self.show_view(self.settings.value("layout/view", "chat"))

    # ── building ────────────────────────────────────────────────────────────
    def _build(self) -> None:
        t = theme.current()
        chat = ChatView(self.api, self.state)
        claude = ClaudeView(self.api, self.state)
        files = FilesView(self.api, self.state)
        usage = UsageView(self.api)
        keys = KeysView(self.api, self.auth)
        self.views = {"chat": chat, "claude": claude, "files": files, "usage": usage, "keys": keys}
        for v in (chat, claude):
            v.status.connect(self.set_route)
            v.usage_changed.connect(self._usage_changed)
        for v in (claude, files, usage, keys):
            v.toast.connect(self.toast)
        chat.open_keys.connect(lambda: self.show_view("keys"))
        claude.open_terminal.connect(lambda opts: self.terminal.open(opts.pop("profile", "claude"), **opts))
        files.open_folder.connect(self.open_folder)
        usage.totals_changed.connect(lambda tot: None)
        keys.open_claude.connect(lambda: self.show_view("claude"))
        keys.keys_changed.connect(lambda: (chat.load_models(), self._refresh_keys_summary()))
        keys.summary.connect(self._paint_keys_summary)
        self.auth.changed.connect(self._auth_changed)
        self.state.project_changed.connect(self._project_changed)

        # Activity bar
        bar = QFrame()
        bar.setObjectName("ActivityBar")
        bar.setFixedWidth(52)
        bl = QVBoxLayout(bar)
        bl.setContentsMargins(6, 10, 6, 10)
        bl.setSpacing(4)
        self.act_group = QButtonGroup(self)
        self.act_buttons: dict[str, QToolButton] = {}
        for key, ic, title, sc in VIEWS:
            b = QToolButton()
            b.setObjectName("Act")
            b.setCheckable(True)
            b.setIcon(icon(ic, t.text2, 20))
            b.setIconSize(b.iconSize().expandedTo(b.iconSize()))
            b.setToolTip(f"{title}  ({QKeySequence(sc).toString(QKeySequence.SequenceFormat.NativeText)})")
            b.clicked.connect(lambda _=False, k=key: self.show_view(k))
            self.act_group.addButton(b)
            self.act_buttons[key] = b
            bl.addWidget(b)
        bl.addStretch(1)
        self.term_btn = QToolButton()
        self.term_btn.setObjectName("Act")
        self.term_btn.setCheckable(True)
        self.term_btn.setIcon(icon("terminal", t.text2, 20))
        self.term_btn.setToolTip(f"Terminal  ({QKeySequence(TERMINAL_KEY).toString(QKeySequence.SequenceFormat.NativeText)})")
        self.term_btn.clicked.connect(lambda: self.toggle_terminal(self.term_btn.isChecked()))
        bl.addWidget(self.term_btn)
        self.account_btn = QToolButton()
        self.account_btn.setObjectName("Act")
        self.account_btn.setIcon(icon("user", t.text2, 20))
        self.account_btn.setToolTip("Account")
        self.account_btn.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)
        self.account_menu = QMenu(self)
        self.account_btn.setMenu(self.account_menu)
        bl.addWidget(self.account_btn)

        # Title strip: project · route · usage chips
        strip = QFrame()
        strip.setObjectName("TitleStrip")
        self.project_btn = QPushButton()
        self.project_btn.setObjectName("Ghost")
        self.project_btn.setIcon(icon("folder-open", t.text2, 15))
        self.project_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.project_menu = QMenu(self)
        self.project_btn.setMenu(self.project_menu)
        self.project_menu.aboutToShow.connect(self._fill_project_menu)
        self.route_label = ElidedLabel("", "StatusText")
        self.route_label.setMaximumWidth(420)
        self.usage_chip = QPushButton()
        self.usage_chip.setObjectName("StatusChip")
        self.usage_chip.setIcon(icon("chart", t.text3, 13))
        self.usage_chip.clicked.connect(lambda: self.show_view("usage"))
        self.claude_chip = QPushButton()
        self.claude_chip.setObjectName("StatusChip")
        self.claude_chip.setIcon(icon("bot", t.text3, 13))
        self.claude_chip.clicked.connect(lambda: self.show_view("claude"))
        self.claude_chip.hide()
        self.route_label.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        strip.setLayout(hbox(self.project_btn, "stretch", self.route_label, self.claude_chip, self.usage_chip, spacing=6, margins=(10, 4, 10, 4)))

        # Views + terminal
        self.stack = QStackedWidget()
        for v in self.views.values():
            self.stack.addWidget(v)
        self.terminal = TerminalPanel(self.api, lambda: self.state.project, lambda: claude.accounts)
        self.terminal.visibility_wanted.connect(self.toggle_terminal)
        self.vsplit = QSplitter(Qt.Orientation.Vertical)
        self.vsplit.addWidget(self.stack)
        self.vsplit.addWidget(self.terminal)
        self.vsplit.setStretchFactor(0, 1)
        self.vsplit.setCollapsible(0, False)
        self.terminal.hide()
        sizes = self.settings.value("layout/vsplit")
        self._term_sizes = [int(x) for x in sizes] if sizes else None

        # Status bar
        sb = QFrame()
        sb.setObjectName("StatusBar")
        self.status_dot = label()
        self.status_dot.setPixmap(icon("check", t.good, 12).pixmap(12, 12))
        self.status_text = label("", "StatusText")
        self.keys_chip = QPushButton("Keys…")
        self.keys_chip.setObjectName("StatusChip")
        self.keys_chip.setIcon(icon("key", t.text3, 13))
        self.keys_chip.clicked.connect(lambda: self.show_view("keys"))
        self.mac_chip = QPushButton("")
        self.mac_chip.setObjectName("StatusChip")
        self.mac_chip.setIcon(icon("cpu", t.text3, 13))
        self.user_chip = QPushButton("")
        self.user_chip.setObjectName("StatusChip")
        self.user_chip.setIcon(icon("user", t.text3, 13))
        self.user_chip.clicked.connect(lambda: self.account_btn.showMenu())
        self.phone_chip = QPushButton("")
        self.phone_chip.setObjectName("StatusChip")
        self.phone_chip.setIcon(icon("phone", t.text3, 13))
        self.phone_chip.clicked.connect(self.open_phone)
        sb.setLayout(hbox(self.status_dot, self.status_text, "stretch", self.phone_chip, self.mac_chip, self.keys_chip, self.user_chip,
                          spacing=6, margins=(10, 2, 8, 2)))

        right = QWidget()
        right.setLayout(vbox(strip, self.vsplit, spacing=0))
        main = QWidget()
        main.setObjectName("Root")
        main.setLayout(hbox(bar, right, spacing=0))
        self.workbench = QWidget()
        self.workbench.setLayout(vbox(main, sb, spacing=0))
        self.root.addWidget(self.workbench)

        self._build_menus()
        self._paint_account()
        self._paint_project()
        self._paint_phone()
        self.runtime_timer = QTimer(self, interval=12000, timeout=self._poll_runtime)
        self.runtime_timer.start()
        self.usage_timer = QTimer(self, interval=60000, timeout=self._refresh_usage_chip)
        self.usage_timer.start()

    def _build_menus(self) -> None:
        mb = self.menuBar()
        mb.clear()
        f = mb.addMenu("&File")
        f.addAction("Open Folder…", QKeySequence("Ctrl+O"), self.open_folder)
        f.addAction("New Chat", QKeySequence("Ctrl+N"), lambda: (self.show_view("chat"), self.views["chat"].new_chat()))
        f.addAction("New Claude Code Session", QKeySequence("Ctrl+Shift+N"), lambda: (self.show_view("claude"), self.views["claude"].new_session()))
        f.addAction("New Terminal", QKeySequence("Ctrl+T"), lambda: self.terminal.open("shell"))
        f.addSeparator()
        f.addAction("Save", QKeySequence.StandardKey.Save, self.views["files"].save_current)
        f.addAction("Close Project", lambda: self.state.select(None))
        f.addSeparator()
        quit_action = f.addAction("Quit Swarm IDE", QKeySequence.StandardKey.Quit, self.close)
        quit_action.setMenuRole(QAction.MenuRole.QuitRole)

        v = mb.addMenu("&View")
        for key, ic, title, sc in VIEWS:
            v.addAction(title, QKeySequence(sc), lambda k=key: self.show_view(k))
        v.addSeparator()
        v.addAction("Toggle Terminal", QKeySequence(TERMINAL_KEY), lambda: self.toggle_terminal(not self.terminal.isVisible()))
        tm = v.addMenu("Theme")
        grp = QActionGroup(self)
        current = self.settings.value("ui/theme", "system")
        for key, title in (("system", "Match System"), ("dark", "Dark"), ("light", "Light")):
            a = tm.addAction(title, lambda k=key: self.set_theme(k))
            a.setCheckable(True)
            a.setChecked(key == current)
            grp.addAction(a)
        v.addAction("Refresh Models", lambda: self.api.post("/api/models/refresh", {}, timeout_ms=60000).ok(
            lambda _: (self.views["chat"].load_models(), self.toast("Model list refreshed", "good"))))

        a = mb.addMenu("&Account")
        a.aboutToShow.connect(lambda: self._fill_account_menu(a))

        h = mb.addMenu("&Help")
        h.addAction("Open Server Log", lambda: QDesktopServices.openUrl(QUrl.fromLocalFile(str(self.server.log_path()))))
        h.addAction("Open Data Folder", lambda: QDesktopServices.openUrl(QUrl.fromLocalFile(str(data_dir()))))
        h.addAction("Open in Browser", lambda: QDesktopServices.openUrl(QUrl(self.api.base)))
        about = h.addAction("About Swarm IDE", self._about)
        about.setMenuRole(QAction.MenuRole.AboutRole)
        self.account_menu.aboutToShow.connect(lambda: self._fill_account_menu(self.account_menu))

    def _fill_account_menu(self, m: QMenu) -> None:
        m.clear()
        u = self.auth.user
        if u:
            m.addSection(f"Signed in as {u['username']}")
            m.addAction("API keys", lambda: self.show_view("keys"))
            m.addAction("Connect a phone…", self.open_phone)
            m.addAction("Change password…", self.auth.change_password)
            m.addSeparator()
            m.addAction("Sign out", self.auth.sign_out)
        else:
            m.addSection("Keep your API keys with your account")
            m.addAction("Sign in…", self.auth.sign_in)
            if self.auth.status.get("canRegister"):
                m.addAction("Create account…", self.auth.create_account)
            m.addSeparator()
            m.addAction("API keys", lambda: self.show_view("keys"))
            m.addAction("Connect a phone…", self.open_phone)

    def _fill_project_menu(self) -> None:
        m = self.project_menu
        m.clear()
        m.addSection("Projects")
        cur = self.state.project
        for p in self.state.projects:
            a = m.addAction(p["name"], lambda pid=p["id"]: self.select_project(pid))
            a.setCheckable(True)
            a.setChecked(bool(cur and cur["id"] == p["id"]))
            a.setToolTip(p.get("folderPath", ""))
        if self.state.projects:
            m.addSeparator()
        m.addAction(icon("folder-open", theme.current().text2, 14), "Open folder…", self.open_folder)
        if cur:
            m.addAction(icon("refresh", theme.current().text2, 14), "Re-index this project", self._reindex)
            m.addAction(icon("x", theme.current().text2, 14), "Close project", lambda: self.select_project(None))
            m.addAction(icon("trash", theme.current().critical, 14), "Remove from list…", self._remove_project)

    # ── actions ─────────────────────────────────────────────────────────────
    def show_view(self, key: str) -> None:
        if key not in self.views:
            key = "chat"
        self.stack.setCurrentWidget(self.views[key])
        self.act_buttons[key].setChecked(True)
        self.settings.setValue("layout/view", key)
        if key == "claude":
            self.views["claude"].load_accounts()
            self.views["claude"].load_history()

    def toggle_terminal(self, show: bool) -> None:
        if show == self.terminal.isVisible():
            self.term_btn.setChecked(show)
            if show:
                self.terminal.ensure_one()
            return
        if not show:
            self._term_sizes = self.vsplit.sizes()
        self.terminal.setVisible(show)
        self.term_btn.setChecked(show)
        self.settings.setValue("layout/terminal", show)
        if show:
            total = sum(self.vsplit.sizes()) or self.height()
            sizes = self._term_sizes if self._term_sizes and len(self._term_sizes) == 2 and self._term_sizes[1] > 80 else [int(total * 0.64), int(total * 0.36)]
            self.vsplit.setSizes(sizes)
            self.terminal.ensure_one()

    def open_folder(self) -> None:
        path = QFileDialog.getExistingDirectory(self, "Open a project folder", self.settings.value("state/lastDir", str(Path.home())))
        if not path:
            return
        self.settings.setValue("state/lastDir", str(Path(path).parent))
        name = Path(path).name

        def created(d):
            pid = d["project"]["id"]
            self.toast(f"Indexing {name} for codebase-aware answers…")
            self.api.post(f"/api/projects/{pid}/reindex", {}, timeout_ms=600000).ok(lambda _: self.toast(f"{name} indexed", "good"))
            self.state.load_projects(lambda: self.select_project(pid))
        self.api.post("/api/projects", {"folderPath": path, "name": name}).ok(created).err(lambda e: self.toast(str(e), "crit"))

    def select_project(self, pid: str | None) -> None:
        files = self.views["files"]
        if self.state.project and pid == self.state.project["id"]:
            return
        n = files.dirty_count()
        if n and QMessageBox.question(self, "Discard unsaved changes?", f"{n} open file{'s have' if n != 1 else ' has'} unsaved changes.") != QMessageBox.StandardButton.Yes:
            return
        files.drop_all()
        self.state.select(pid)

    def _project_changed(self) -> None:
        self._paint_project()
        chat = self.views["chat"]
        chat.chat_id = None
        chat.load_chats()
        self.views["files"].load_tree()
        self.views["claude"].project_changed()

    def _reindex(self) -> None:
        p = self.state.project
        self.toast("Re-indexing…")
        self.api.post(f"/api/projects/{p['id']}/reindex", {}, timeout_ms=600000).ok(lambda _: self.toast("Index updated", "good")).err(lambda e: self.toast(str(e), "crit"))

    def _remove_project(self) -> None:
        p = self.state.project
        if QMessageBox.question(self, "Remove project?", f"“{p['name']}” leaves the project list with its chats and index. Files on disk are not touched.") != QMessageBox.StandardButton.Yes:
            return
        self.api.delete(f"/api/projects/{p['id']}").ok(lambda _: (self.state.select(None), self.state.load_projects(self._paint_project)))

    def _paint_project(self) -> None:
        p = self.state.project
        self.project_btn.setText(f"  {p['name']}" if p else "  No project — open a folder")
        self.project_btn.setToolTip(p.get("folderPath", "") if p else "Open a project folder")
        self.setWindowTitle(f"{p['name']} — {APP_NAME}" if p else APP_NAME)
        if p and sys.platform == "darwin":
            self.setWindowFilePath(p.get("folderPath", ""))

    def set_route(self, text: str, state: str) -> None:
        self.route_label.setText(text)

    def _usage_changed(self) -> None:
        self.views["usage"].changed()
        QTimer.singleShot(800, self._refresh_usage_chip)

    def _refresh_usage_chip(self) -> None:
        if not self.api or not self.isVisible():
            return

        def got(d):
            t = d.get("totals") or {}
            self.usage_chip.setText(f"{fmt_num(t.get('totalTokens', 0))} tokens · 24h")
            self.usage_chip.setToolTip(f"{fmt_int(t.get('totalTokens', 0))} tokens in the last 24 hours ({fmt_int(t.get('completed', 0))} requests) — open the dashboard")
            accts = list(((d.get("claude") or {}).get("accounts") or {}).values()) or ([d["claude"]["rateLimit"]] if (d.get("claude") or {}).get("rateLimit") else [])
            w = next((((a or {}).get("unifiedWindows") or {}).get("five_hour") for a in accts if ((a or {}).get("unifiedWindows") or {}).get("five_hour")), None)
            if w and isinstance(w.get("utilization"), (int, float)):
                self.claude_chip.setText(f"Claude {fmt_pct(w['utilization'])}")
                self.claude_chip.setToolTip(f"Claude subscription: {fmt_pct(w['utilization'])} of the 5-hour window used")
                self.claude_chip.show()
        self.api.get("/api/usage/summary?range=24h").ok(got)

    def _refresh_keys_summary(self) -> None:
        self.views["keys"].refresh()

    def _paint_keys_summary(self, ready: int, total: int) -> None:
        self.keys_chip.setText(f"{ready}/{total} keys ready" if total else "No API keys — add one")
        self.keys_chip.setToolTip("Open API keys")

    def _poll_runtime(self) -> None:
        if not self.api or self.isMinimized() or not self.isVisible():
            return   # nothing to show: let the Mac idle

        def got(r):
            s, c = r.get("state") or {}, r.get("concurrency") or {}
            bits = []
            if s.get("lowPowerMode"):
                bits.append("Low Power Mode")
            if s.get("pressure") and s["pressure"] != "normal":
                bits.append(f"memory {s['pressure']}")
            if s.get("thermal") and s["thermal"] != "nominal":
                bits.append(f"thermal {s['thermal']}")
            if s.get("load") == "saturated":
                bits.append("CPU saturated")
            self.mac_chip.setText(" · ".join(bits) if bits else f"{round(s.get('freePercent') or 0)}% memory free")
            cores = s.get("cores") or {}
            chip = (f"{cores.get('performance')}P + {cores.get('efficiency')}E cores" if cores else "Apple Silicon") if s.get("appleSilicon") else (s.get("platform") or "not a Mac")
            self.mac_chip.setToolTip("\n".join([
                f"Apple Silicon governor — {chip}",
                f"Memory: {round(s.get('freePercent') or 0)}% free, {(s.get('availableGb') or 0):.1f} GB available, pressure {s.get('pressure')}",
                f"Thermal: {s.get('thermal')} · Power: {s.get('powerSource')}{' · Low Power Mode' if s.get('lowPowerMode') else ''}",
                f"Local generation: {'allowed' if c.get('local') else 'paused — routed to hosted providers'} · background workers {c.get('background')}",
                "Background work runs on the efficiency cores."]))
        self.api.get("/api/runtime").ok(got).err(lambda e: self.mac_chip.setText("governor offline"))

    def _auth_changed(self, status: dict) -> None:
        self._paint_account()
        if not getattr(self, "_booted", False):
            if status.get("user") or not status.get("requireLogin"):
                self._boot_workspace()
            return
        # Keys follow the account: reload everything that depends on them.
        self.views["chat"].load_models()
        self.views["keys"].refresh()
        self._refresh_usage_chip()

    def _paint_account(self) -> None:
        u = self.auth.user
        self.user_chip.setText(u["username"] if u else "Not signed in")
        self.user_chip.setToolTip("Signed in — your API keys are loaded from your account" if u else "Sign in to keep your API keys with your account")
        self.account_btn.setToolTip(f"Account — {u['username']}" if u else "Account — sign in")

    def _auth_required(self, message: str) -> None:
        if self._auth_prompting:
            return
        self._auth_prompting = True
        QTimer.singleShot(0, lambda: (self.auth.sign_in(), setattr(self, "_auth_prompting", False)))

    def set_theme(self, key: str) -> None:
        self.settings.setValue("ui/theme", key)
        self.retheme()

    def retheme(self) -> None:
        """Re-apply the palette and stylesheet. Icons follow on their own (they resolve their
        colour when painted); views that draw content from data are re-rendered."""
        apply_theme(QApplication.instance())
        for w in QApplication.allWidgets():
            w.update()
        if self.views:
            self.views["keys"].paint()
            self.views["usage"].paint()
            self.views["claude"]._paint_accounts()

    def toast(self, text: str, kind: str = "info") -> None:
        self.toasts.show_toast(text, kind)

    def _about(self) -> None:
        QMessageBox.about(self, "About Swarm IDE",
                          f"<b>Swarm IDE</b> {__version__}<br>Multi-provider AI coding workbench — chat, Claude Code, terminal and usage."
                          f"<br><br>Data: {data_dir()}<br>Server: {self.api.base if self.api else '—'}")

    # ── shutdown ────────────────────────────────────────────────────────────
    def closeEvent(self, e) -> None:
        files = self.views.get("files")
        n = files.dirty_count() if files else 0
        if n and QMessageBox.question(self, "Quit with unsaved changes?", f"{n} open file{'s have' if n != 1 else ' has'} unsaved changes. Quit anyway?") != QMessageBox.StandardButton.Yes:
            e.ignore()
            return
        self._closing = True
        self.settings.setValue("window/geometry", self.saveGeometry())
        if getattr(self, "vsplit", None) is not None and self.terminal.isVisible():
            self.settings.setValue("layout/vsplit", self.vsplit.sizes())
        for key in ("chat", "claude"):
            v = self.views.get(key)
            if v is not None and v.stream:
                v.stream.abort()
        self.server.stop()
        e.accept()


def apply_theme(app) -> None:
    pref = QSettings().value("ui/theme", "system")
    tokens = theme.DARK if pref == "dark" else theme.LIGHT if pref == "light" else None
    theme.apply(app, tokens)


def diagnose() -> int:
    import json
    import platform

    from PySide6 import __version__ as pyside_version

    from .server import bundle_root, node_binary, server_dir
    QApplication.setOrganizationName("LaunchPixel")
    QApplication.setApplicationName(APP_NAME)
    try:
        import keyring
        backend = type(keyring.get_keyring()).__module__ + "." + type(keyring.get_keyring()).__name__
    except Exception as e:  # noqa: BLE001
        backend = f"unavailable: {e}"
    print(json.dumps({
        "version": __version__, "python": platform.python_version(), "pyside": pyside_version,
        "machine": platform.machine(), "frozen": bundle_root() is not None,
        "server": str(server_dir()), "node": node_binary(), "data": str(data_dir()), "keyring": backend,
    }, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="swarm-ide", description="Swarm IDE desktop app")
    parser.add_argument("--server", help="connect to a running Swarm IDE server (e.g. http://127.0.0.1:3000) instead of starting one")
    parser.add_argument("--screenshot", help=argparse.SUPPRESS)
    parser.add_argument("--profile", help=argparse.SUPPRESS)   # isolated settings, no keychain (tests)
    parser.add_argument("--diagnose", action="store_true", help="print where the app finds its server, Node.js and data, then exit")
    args, _qt = parser.parse_known_args(argv if argv is not None else sys.argv[1:])
    if args.diagnose:
        return diagnose()
    if args.profile:
        QSettings.setDefaultFormat(QSettings.Format.IniFormat)
        QSettings.setPath(QSettings.Format.IniFormat, QSettings.Scope.UserScope, args.profile)
        os.environ["SWARM_NO_KEYRING"] = "1"

    QApplication.setHighDpiScaleFactorRoundingPolicy(Qt.HighDpiScaleFactorRoundingPolicy.PassThrough)
    app = QApplication([sys.argv[0], *_qt])
    app.setApplicationName(APP_NAME)
    app.setApplicationDisplayName(APP_NAME)
    app.setOrganizationName("LaunchPixel")
    app.setOrganizationDomain("launchpixel.in")
    app.setApplicationVersion(__version__)
    app.setWindowIcon(QIcon(QPixmap.fromImage(app_icon_image(512))))
    apply_theme(app)
    win = MainWindow(server_url=args.server or os.environ.get("SWARM_SERVER_URL"))
    try:   # follow the system's light/dark switch live
        QGuiApplication.styleHints().colorSchemeChanged.connect(
            lambda _s: QSettings().value("ui/theme", "system") == "system" and win.retheme())
    except AttributeError:
        pass
    win.show()
    win.start()
    if args.screenshot:
        from .shots import schedule
        schedule(win, args.screenshot)
    code = app.exec()
    win.server.stop()
    return code
