"""Claude Code: the user's own Claude Code working in the project, every tool call streamed
as it happens, exact cost per turn — and several Claude accounts, switchable mid-session
with the conversation carried over."""

from __future__ import annotations

import json
import time

from PySide6.QtCore import QSettings, Qt, QTimer, Signal
from PySide6.QtGui import QColor, QSyntaxHighlighter, QTextCharFormat
from PySide6.QtWidgets import (QCheckBox, QComboBox, QFileDialog, QFrame, QInputDialog, QListWidget, QListWidgetItem,
                               QMenu, QMessageBox, QPlainTextEdit, QProgressBar, QScrollArea, QSizePolicy, QSplitter, QToolButton,
                               QVBoxLayout, QWidget)

from . import theme
from .chat import Composer, notice, user_bubble
from .icons import icon
from .widgets import (ElidedLabel, MarkdownView, badge, button, clear, fmt_ago, fmt_int, fmt_ms, fmt_num, fmt_pct,
                      fmt_usd, hbox, label, plural, side_list, vbox)

TOOL_ICONS = {"Read": "file", "Write": "file", "Edit": "pencil", "MultiEdit": "pencil", "Bash": "terminal",
              "Glob": "search", "Grep": "search", "WebFetch": "globe", "WebSearch": "globe", "Task": "bot",
              "Agent": "bot", "TodoWrite": "list", "NotebookEdit": "pencil"}


class DiffHighlighter(QSyntaxHighlighter):
    def highlightBlock(self, text: str) -> None:
        t = theme.current()
        if text.startswith("+ "):
            fmt = QTextCharFormat()
            fmt.setForeground(QColor(t.good))
            self.setFormat(0, len(text), fmt)
        elif text.startswith("- "):
            fmt = QTextCharFormat()
            fmt.setForeground(QColor(t.critical))
            self.setFormat(0, len(text), fmt)


class ToolCard(QFrame):
    """One tool call: name, a one-line summary, and an expandable body with its input and result."""

    def __init__(self, name: str, summary: str, body: str, done: bool, nested: bool, diff: bool = False):
        super().__init__()
        self.setObjectName("ToolCard")
        t = theme.current()
        self.toggle = QToolButton()
        self.toggle.setIcon(icon(TOOL_ICONS.get(name, "wrench"), t.text3, 14))
        self.toggle.setText(f"  {name}")
        self.toggle.setToolButtonStyle(Qt.ToolButtonStyle.ToolButtonTextBesideIcon)
        self.toggle.setAutoRaise(True)
        self.toggle.setCheckable(True)
        self.toggle.setStyleSheet("font-weight: 600;")
        self.arg = ElidedLabel(summary[:400], "Muted", Qt.TextElideMode.ElideMiddle)
        self.state = label()
        self.set_state("ok" if done else "run")
        self.body = QPlainTextEdit(body)
        self.body.setReadOnly(True)
        self.body.setFont(theme.mono_font(11.5))
        self.body.setLineWrapMode(QPlainTextEdit.LineWrapMode.NoWrap)
        self.body.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        self._fit_body()
        self.body.hide()
        if diff:
            self._hl = DiffHighlighter(self.body.document())
        self.toggle.toggled.connect(self.body.setVisible)
        head = hbox(self.toggle, self.arg, "stretch", self.state, spacing=6)
        head.setStretch(1, 1)
        lay = vbox(head, self.body, spacing=4, margins=(8, 4, 8, 6))
        self.setLayout(lay)
        if nested:
            self.setContentsMargins(22, 0, 0, 0)

    def set_state(self, kind: str) -> None:
        t = theme.current()
        name, color = {"run": ("refresh", t.text3), "ok": ("check", t.good), "err": ("x", t.critical)}[kind]
        self.state.setPixmap(icon(name, color, 14).pixmap(14, 14))

    def _fit_body(self) -> None:
        lines = self.body.document().blockCount()
        self.body.setFixedHeight(min(260, lines * self.body.fontMetrics().lineSpacing() + 18))

    def set_result(self, text: str, is_error: bool) -> None:
        self.set_state("err" if is_error else "ok")
        if text:
            shown = text if len(text) <= 6000 else f"{text[:6000]}\n… ({fmt_int(len(text) - 6000)} more characters)"
            self.body.setPlainText(f"{self.body.toPlainText()}\n\n{shown}")
            self._fit_body()
        if is_error:
            self.toggle.setChecked(True)


def meter(title: str, w: dict | None) -> QWidget | None:
    if not w or not isinstance(w.get("utilization"), (int, float)):
        return None
    f = float(w["utilization"])
    resets = ""
    if w.get("resetsAt"):
        resets = " · resets " + time.strftime("%H:%M", time.localtime(float(w["resetsAt"])))
    bar = QProgressBar()
    bar.setRange(0, 1000)
    bar.setValue(int(min(1.0, f) * 1000))
    bar.setTextVisible(False)
    bar.setFixedHeight(6)
    bar.setProperty("level", "crit" if f >= 0.9 else "warn" if f >= 0.7 else "ok")
    box = QWidget()
    box.setLayout(vbox(hbox(label(title, "Hint"), "stretch", label(f"{fmt_pct(f)}{resets}", "Hint")), bar, spacing=3))
    return box


class ClaudeView(QWidget):
    status = Signal(str, str)
    usage_changed = Signal()
    open_terminal = Signal(dict)
    toast = Signal(str, str)

    def __init__(self, api, app_state):
        super().__init__()
        self.api = api
        self.state = app_state
        self.settings = QSettings()
        self.info: dict = {}
        self.sessions: list[dict] = []
        self.accounts: list[dict] = []
        self.current: dict | None = None
        self.stream = None
        self.cards: dict[str, ToolCard] = {}
        self.text_view: MarkdownView | None = None
        self.text_buf = ""
        self._paint = QTimer(self, singleShot=True, interval=50, timeout=self._flush_paint)
        self._login_poll = QTimer(self, interval=6000, timeout=self._poll_login)
        self._login_dir = None
        self._login_tries = 0

        # ── side column ─────────────────────────────────────────────────────
        self.session_list = QListWidget()
        side_list(self.session_list)
        self.session_list.itemClicked.connect(lambda it: self.open_session(it.data(Qt.ItemDataRole.UserRole)))
        self.session_list.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.session_list.customContextMenuRequested.connect(self._session_menu)
        self.account_box = QVBoxLayout()
        self.account_box.setSpacing(8)
        self.history_list = QListWidget()
        side_list(self.history_list)
        self.history_list.itemClicked.connect(self._history_menu)
        side_inner = QWidget()
        side_inner.setLayout(vbox(
            hbox(label("SESSIONS", "SectionTitle"), "stretch", button("New", "ghost", "plus", "New session", self.new_session)),
            self.session_list,
            hbox(label("CLAUDE ACCOUNTS", "SectionTitle"), "stretch", button("Add", "ghost", "plus", "Add another Claude account", self.add_account)),
            self.account_box,
            hbox(label("HISTORY", "SectionTitle"), "stretch", button("", "ghost", "refresh", "Refresh", self.load_history)),
            self.history_list,
            spacing=8, margins=(10, 10, 8, 10)))
        self.session_list.setMinimumHeight(120)
        self.history_list.setMinimumHeight(120)
        side = QScrollArea()
        side.setWidgetResizable(True)
        side.setFrameShape(QFrame.Shape.NoFrame)
        side.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        side.setWidget(side_inner)
        side.setMinimumWidth(250)

        # ── head ────────────────────────────────────────────────────────────
        self.head_title = ElidedLabel("New session", "H3")
        self.head_sub = label("", "Muted")
        self.acct_combo = QComboBox()
        self.acct_combo.setToolTip("Claude account for the next turn")
        self.acct_combo.activated.connect(self._acct_picked)
        self.effort = QComboBox()
        self.effort.setToolTip("Reasoning effort")
        self.effort.activated.connect(lambda _: self._patch({"effort": self.effort.currentData()}))
        self.auto = QCheckBox("Auto-switch")
        self.auto.setToolTip("When this account hits its usage limit, continue on the next signed-in account")
        self.auto.toggled.connect(lambda v: self.current and self._patch({"autoSwitch": v}))
        self.spent = label("", "Muted")
        self.term_btn = button("", "ghost", "terminal", "Continue this session interactively in a terminal", lambda: self.open_in_terminal(self.current))
        head = QWidget()
        head.setObjectName("TitleStrip")
        self.acct_combo.setMinimumWidth(150)
        self.effort.setMinimumWidth(120)
        head_lay = hbox(self.head_title, self.head_sub, self.acct_combo, self.effort, self.auto, self.spent, self.term_btn, spacing=10, margins=(16, 8, 12, 8))
        head_lay.setStretch(0, 1)
        head.setLayout(head_lay)

        # ── transcript ──────────────────────────────────────────────────────
        self.inner = QWidget()
        self.msgs = QVBoxLayout(self.inner)
        self.msgs.setContentsMargins(22, 16, 22, 12)
        self.msgs.setSpacing(10)
        self.msgs.addStretch(1)
        self.scroll = QScrollArea()
        self.scroll.setWidgetResizable(True)
        self.scroll.setWidget(self.inner)
        self.scroll.setFrameShape(QFrame.Shape.NoFrame)
        self.scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)   # content wraps
        self._pinned = True
        self.scroll.verticalScrollBar().rangeChanged.connect(lambda _a, mx: self._pinned and self.scroll.verticalScrollBar().setValue(mx))
        self.scroll.verticalScrollBar().valueChanged.connect(lambda v: setattr(self, "_pinned", self.scroll.verticalScrollBar().maximum() - v < 80))

        # ── composer ────────────────────────────────────────────────────────
        self.composer = Composer("Describe a task — Claude Code reads, edits and runs commands in the project folder…")
        self.composer.submitted.connect(self.send)
        self.composer.stop_requested.connect(self.stop)
        self.mode = QComboBox()
        self.mode.setToolTip("What Claude Code may do without asking")
        self.mode.activated.connect(self._mode_picked)
        self.model = QComboBox()
        self.model.activated.connect(self._model_picked)
        self.composer.add_control(self.mode)
        self.composer.add_control(self.model)
        self.composer.finish_bar()

        main = QWidget()
        main.setLayout(vbox(head, self.scroll, vbox(self.composer, margins=(18, 4, 18, 12)), spacing=0))
        split = QSplitter()
        split.addWidget(side)
        split.addWidget(main)
        split.setStretchFactor(1, 1)
        split.setSizes([270, 900])
        self.setLayout(vbox(split))
        self._render_intro()
        self._paint_head()

    # ── loading ─────────────────────────────────────────────────────────────
    def installed(self) -> bool:
        return bool(self.info.get("installed"))

    def load(self) -> None:
        def got(d):
            self.info = d
            self._paint_options()
            if not self.current:
                self._render_intro()
            self.load_sessions()
            self.load_accounts()
            self.load_history()
        self.api.get("/api/claude/status").ok(got).err(lambda e: None)

    def _paint_options(self) -> None:
        modes = self.info.get("permissionModes") or {"acceptEdits": "Edit files"}
        self.mode.clear()
        for k, v in modes.items():
            self.mode.addItem(v.split(" — ")[0], k)
            self.mode.setItemData(self.mode.count() - 1, v, Qt.ItemDataRole.ToolTipRole)
        self.model.clear()
        for m in self.info.get("models") or ["default"]:
            self.model.addItem("Default model" if m == "default" else m.capitalize(), m)
        self.effort.clear()
        for e in self.info.get("efforts") or ["default"]:
            self.effort.addItem("Effort: default" if e == "default" else f"Effort: {e}", e)
        cur = self.current or {}
        self._select(self.mode, cur.get("permissionMode") or self.settings.value("claude/mode", "acceptEdits"))
        self._select(self.model, cur.get("model") or self.settings.value("claude/model", "default"))
        self._select(self.effort, cur.get("effort") or "default")

    @staticmethod
    def _select(combo: QComboBox, value) -> None:
        i = combo.findData(value)
        if i >= 0:
            combo.setCurrentIndex(i)

    def load_sessions(self) -> None:
        def got(d):
            self.sessions = d.get("sessions", [])
            self.session_list.clear()
            proj = self.state.project
            mine = [s for s in self.sessions if not proj or s.get("projectId") in (proj["id"], None)]
            t = theme.current()
            for s in mine:
                running = s.get("status") == "running"
                it = QListWidgetItem(icon("refresh" if running else "bot", t.series1 if running else t.text3, 14),
                                     f"{s.get('title')}\n{plural(s.get('turns') or 0, 'turn')} · {fmt_usd((s.get('totals') or {}).get('costUsd', 0))} · {fmt_ago(s.get('updatedAt'))}")
                it.setData(Qt.ItemDataRole.UserRole, s["id"])
                it.setToolTip(s.get("cwd", ""))
                self.session_list.addItem(it)
                if self.current and self.current["id"] == s["id"]:
                    it.setSelected(True)
            if not mine:
                it = QListWidgetItem("No sessions yet — describe a task below.")
                it.setFlags(Qt.ItemFlag.NoItemFlags)
                self.session_list.addItem(it)
            if not self.current:
                saved = self.settings.value("claude/session")
                if saved and any(s["id"] == saved for s in mine):
                    self.open_session(saved)
        if self.installed():
            self.api.get("/api/claude/sessions").ok(got)

    def load_accounts(self, fresh: bool = False) -> None:
        def got(d):
            self.accounts = d.get("accounts", [])
            self._paint_accounts()
            self._paint_head()
        if self.installed():
            self.api.get(f"/api/claude/accounts{'?fresh=1' if fresh else ''}").ok(got)

    def _paint_accounts(self) -> None:
        clear(self.account_box)
        t = theme.current()
        for a in self.accounts:
            st = a.get("status") or {}
            windows = (a.get("limits") or {}).get("unifiedWindows") or {}
            dot = label()
            color = t.good if st.get("loggedIn") else t.warning if st.get("loggedIn") is False else t.text3
            dot.setPixmap(icon("user", color, 14).pixmap(14, 14))
            name = label(a.get("label", ""), "H3")
            sub = (f"{st.get('email') or 'signed in'}{' · ' + st['plan'] if st.get('plan') else ''}" if st.get("loggedIn")
                   else "Not signed in" if st.get("loggedIn") is False else "Checking…")
            more = QToolButton()
            more.setIcon(icon("sliders", t.text3, 14))
            more.setAutoRaise(True)
            more.setToolTip("Account actions")
            more.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)
            more.setMenu(self._account_menu(a, more))
            card = QFrame()
            card.setObjectName("Card")
            rows = [hbox(dot, name, badge("default", "accent") if a.get("isDefault") else None, "stretch", more, spacing=6),
                    label(sub, "Muted", wrap=True),
                    meter("5-hour window", windows.get("five_hour")),
                    meter("7-day window", windows.get("seven_day"))]
            if st.get("loggedIn") is False:
                rows.append(button("Sign in to this account", "", "user", on=lambda d=a["dir"]: self.login_account(d)))
            card.setLayout(vbox(*rows, spacing=5, margins=(10, 8, 10, 10)))
            self.account_box.addWidget(card)
        if not self.accounts:
            self.account_box.addWidget(label("No Claude accounts found.", "Muted"))

    def _account_menu(self, a: dict, parent) -> QMenu:
        m = QMenu(parent)
        st = a.get("status") or {}
        if not a.get("isDefault"):
            m.addAction("Make default", lambda: self.api.patch("/api/claude/accounts", {"dir": a["dir"], "makeDefault": True}).ok(lambda _: self.load_accounts()))
        if self.current:
            m.addAction("Use for this session", lambda: self.switch_account(a["dir"]))
        m.addAction("Sign in again" if st.get("loggedIn") else "Sign in", lambda: self.login_account(a["dir"]))
        m.addAction("Rename…", lambda: self._rename_account(a))
        m.addAction("Refresh status", lambda: self.load_accounts(fresh=True))
        if not a.get("isHome"):
            m.addSeparator()
            m.addAction("Remove from list…", lambda: self._remove_account(a))
        return m

    def _rename_account(self, a: dict) -> None:
        text, ok = QInputDialog.getText(self, "Rename account", "Name", text=a.get("label", ""))
        if ok and text.strip():
            self.api.patch("/api/claude/accounts", {"dir": a["dir"], "label": text.strip()}).ok(lambda _: self.load_accounts())

    def _remove_account(self, a: dict) -> None:
        if QMessageBox.question(self, "Remove account?", f"“{a.get('label')}” leaves this list. Its config folder ({a['dir']}) and login stay on disk.") == QMessageBox.StandardButton.Yes:
            self.api.delete("/api/claude/accounts", {"dir": a["dir"]}).ok(lambda _: self.load_accounts())

    def acct_label(self, d: str | None) -> str:
        a = next((x for x in self.accounts if x["dir"] == d), None)
        if not a:
            return (d or "default").rstrip("/").split("/")[-1]
        st = a.get("status") or {}
        return f"{a['label']} ({st['email']})" if st.get("email") else a["label"]

    def add_account(self) -> None:
        name, ok = QInputDialog.getText(self, "Add a Claude account", "Name (e.g. work, personal)")
        if not ok or not name.strip():
            return
        self.api.post("/api/claude/accounts", {"label": name.strip()}).ok(
            lambda d: (self.login_account(d["account"]["dir"]), self.load_accounts())).err(lambda e: self.toast.emit(str(e), "crit"))

    def login_account(self, d: str) -> None:
        self.open_terminal.emit({"profile": "claude-login", "accountDir": d, "title": f"sign in · {self.acct_label(d)}"})
        self.toast.emit("Finish signing in from the terminal (a browser window opens). This list updates by itself.", "info")
        self._login_dir, self._login_tries = d, 0
        self._login_poll.start()

    def _poll_login(self) -> None:
        self._login_tries += 1
        if self._login_tries > 40:
            self._login_poll.stop()
            return

        def got(data):
            a = next((x for x in data.get("accounts", []) if x["dir"] == self._login_dir), None)
            if a and (a.get("status") or {}).get("loggedIn"):
                self._login_poll.stop()
                self.toast.emit(f"Signed in: {(a.get('status') or {}).get('email') or a['label']}", "good")
                self.accounts = data.get("accounts", [])
                self._paint_accounts()
                self._paint_head()
        self.api.get("/api/claude/accounts?fresh=1").ok(got)

    def switch_account(self, d: str, then=None) -> None:
        if not self.current:
            return

        def done(data):
            self.current = {**self.current, **data["session"]}
            self._paint_head()
            self.toast.emit(f"Next turn runs on {self.acct_label(d)} — the conversation comes along.", "good")
            if then:
                then()
        self.api.patch(f"/api/claude/sessions/{self.current['id']}", {"accountDir": d}).ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    def _acct_picked(self, i: int) -> None:
        d = self.acct_combo.itemData(i)
        if d == "__add":
            self._paint_head()
            self.add_account()
        elif d and self.current and d != (self.current.get("accountDir") or self.info.get("defaultAccount")):
            self.switch_account(d)

    # ── history (Claude Code's own store, every account) ────────────────────
    def load_history(self) -> None:
        self.history_list.clear()
        proj = self.state.project
        if not self.installed():
            return
        if not proj:
            it = QListWidgetItem("Open a project to see its Claude Code sessions, including terminal ones.")
            it.setFlags(Qt.ItemFlag.NoItemFlags)
            self.history_list.addItem(it)
            return

        def got(d):
            known = {s.get("claudeSessionId") for s in self.sessions if s.get("claudeSessionId")}
            rows = [r for r in d.get("sessions", []) if r["sessionId"] not in known][:15]
            t = theme.current()
            for r in rows:
                it = QListWidgetItem(icon("history", t.text3, 14), f"{r.get('title') or r['sessionId'][:8]}\n{r.get('accountLabel')} · {fmt_ago(r.get('mtime'))}")
                it.setData(Qt.ItemDataRole.UserRole, r)
                it.setToolTip(r.get("title", ""))
                self.history_list.addItem(it)
            if not rows:
                it = QListWidgetItem("No other Claude Code sessions for this folder.")
                it.setFlags(Qt.ItemFlag.NoItemFlags)
                self.history_list.addItem(it)
        self.api.get(f"/api/claude/history?projectId={proj['id']}").ok(got)

    def _history_menu(self, item) -> None:
        r = item.data(Qt.ItemDataRole.UserRole)
        if not r:
            return
        m = QMenu(self)
        m.addAction(icon("bot", theme.current().text2, 14), "Continue in this panel", lambda: self._adopt(r))
        m.addSection("Continue in a terminal on…")
        proj = self.state.project
        for a in self.accounts:
            if (a.get("status") or {}).get("loggedIn"):
                m.addAction(icon("terminal", theme.current().text2, 14), f"{a['label']}{' (original)' if a['dir'] == r['accountDir'] else ''}",
                            lambda a=a: self.open_terminal.emit({"profile": "claude", "resume": r["sessionId"], "accountDir": a["dir"],
                                                                 "fromAccountDir": r["accountDir"], "projectId": proj and proj["id"],
                                                                 "title": f"claude · {(r.get('title') or '')[:24]}"}))
        m.exec(self.history_list.mapToGlobal(self.history_list.visualItemRect(item).bottomLeft()))

    def _adopt(self, r: dict) -> None:
        body = {"projectId": self.state.project and self.state.project["id"], "title": (r.get("title") or "")[:80],
                "resumeSessionId": r["sessionId"], "fromAccountDir": r["accountDir"],
                "permissionMode": self.mode.currentData(), "model": self.model.currentData()}

        def done(d):
            self.toast.emit("Picked up — your next message continues that conversation.", "good")
            self.open_session(d["session"]["id"])
            self.load_sessions()
        self.api.post("/api/claude/sessions", body).ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    # ── sessions ────────────────────────────────────────────────────────────
    def _session_menu(self, pos) -> None:
        item = self.session_list.itemAt(pos)
        sid = item and item.data(Qt.ItemDataRole.UserRole)
        s = next((x for x in self.sessions if x["id"] == sid), None)
        if not s:
            return
        m = QMenu(self)
        m.addAction("Rename…", lambda: self._rename_session(s))
        m.addAction("Continue in terminal", lambda: self.open_in_terminal(s))
        m.addSeparator()
        m.addAction("Delete…", lambda: self._delete_session(s))
        m.exec(self.session_list.mapToGlobal(pos))

    def _rename_session(self, s: dict) -> None:
        text, ok = QInputDialog.getText(self, "Rename session", "Title", text=s.get("title", ""))
        if ok and text.strip():
            self.api.patch(f"/api/claude/sessions/{s['id']}", {"title": text.strip()}).ok(lambda _: self.load_sessions())

    def _delete_session(self, s: dict) -> None:
        if QMessageBox.question(self, "Delete session?", f"“{s.get('title')}” leaves the panel. Claude Code's own transcript stays on disk and can still be resumed from History.") != QMessageBox.StandardButton.Yes:
            return

        def done(_):
            if self.current and self.current["id"] == s["id"]:
                self.new_session()
            self.load_sessions()
        self.api.delete(f"/api/claude/sessions/{s['id']}").ok(done)

    def open_in_terminal(self, s: dict | None) -> None:
        if not s:
            return
        if not s.get("claudeSessionId"):
            self.toast.emit("Send a first message — then the session can continue in a terminal.", "warn")
            return
        self.open_terminal.emit({"profile": "claude", "resume": s["claudeSessionId"], "accountDir": s.get("accountDir") or self.info.get("defaultAccount"),
                                 "fromAccountDir": s.get("lastAccountDir"), "projectId": s.get("projectId"), "cwd": s.get("cwd"),
                                 "title": f"claude · {s.get('title', '')[:20]}"})

    def open_session(self, sid: str | None) -> None:
        if not sid or self.stream:
            return

        def got(d):
            self.current = d["session"]
            self.settings.setValue("claude/session", sid)
            self._paint_options()
            self._paint_head()
            self._render_transcript(d.get("transcript") or [])
            for i in range(self.session_list.count()):
                it = self.session_list.item(i)
                it.setSelected(it.data(Qt.ItemDataRole.UserRole) == sid)
        self.api.get(f"/api/claude/sessions/{sid}").ok(got).err(lambda e: self.toast.emit(str(e), "crit"))

    def new_session(self) -> None:
        if self.stream:
            return
        self.current = None
        self.settings.setValue("claude/session", "")
        self._render_intro()
        self._paint_head()
        self.load_sessions()
        self.composer.edit.setFocus()

    def project_changed(self) -> None:
        if self.stream:
            return
        self.current = None
        self._render_intro()
        self._paint_head()
        self.load_sessions()
        self.load_history()

    # ── painting ────────────────────────────────────────────────────────────
    def _paint_head(self) -> None:
        cur = self.current
        proj = self.state.project
        for w in (self.acct_combo, self.effort, self.auto, self.spent, self.term_btn):
            w.setVisible(bool(cur))
        if not cur:
            self.head_title.setText("New session")
            self.head_sub.setText(proj["folderPath"] if proj else "no folder")
            return
        self.head_title.setText(cur.get("title", ""))
        self.head_title.setToolTip(cur.get("cwd", ""))
        self.head_sub.setText("")
        self.acct_combo.clear()
        active = cur.get("accountDir") or self.info.get("defaultAccount")
        for a in self.accounts:
            signed_out = (a.get("status") or {}).get("loggedIn") is False
            self.acct_combo.addItem(icon("user", theme.current().text3, 14), f"{a['label']}{' (signed out)' if signed_out else ''}", a["dir"])
        self.acct_combo.addItem("Add account…", "__add")
        self._select(self.acct_combo, active)
        self._select(self.effort, cur.get("effort") or "default")
        self.auto.blockSignals(True)
        self.auto.setChecked(bool(cur.get("autoSwitch")))
        self.auto.blockSignals(False)
        self.auto.setVisible(len(self.accounts) > 1)
        t = cur.get("totals") or {}
        tin = (t.get("inputTokens") or 0) + (t.get("cacheReadTokens") or 0) + (t.get("cacheWriteTokens") or 0)
        self.spent.setText(f"{fmt_usd(t.get('costUsd', 0))} spent · {fmt_num(tin)} in · {fmt_num(t.get('outputTokens', 0))} out")

    def _clear(self) -> None:
        clear(self.msgs)
        self.msgs.addStretch(1)
        self.cards = {}
        self.text_view = None
        self.text_buf = ""
        self._intro_shown = False

    def _add(self, w: QWidget) -> None:
        self.msgs.insertWidget(self.msgs.count() - 1, w)

    def _render_intro(self) -> None:
        self._clear()
        proj = self.state.project
        w = QWidget()
        if self.info and not self.installed():
            title = label("Claude Code is not installed", "H1")
            sub = label("Install Claude Code and sign in once — then it can work in your projects from here: reading, editing and running commands.", "Muted", wrap=True)
            act = hbox("stretch", button("Get Claude Code", "primary", "external", on=lambda: __import__("webbrowser").open("https://claude.com/claude-code")), "stretch")
        else:
            title = label(f"Claude Code in {proj['name']}" if proj else "Claude Code", "H1")
            sub = label("Describe a task. Claude Code reads the code, edits files and runs commands in this folder — every step appears here as it happens."
                        if proj else "Open a project folder first — Claude Code works inside a folder (or pick one when you send).", "Muted", wrap=True)
            act = hbox("stretch",
                       button("Interactive in a terminal", "", "terminal", "The full Claude Code interface, in this project",
                              lambda: self.open_terminal.emit({"profile": "claude", "projectId": proj and proj["id"], "accountDir": self.info.get("defaultAccount"), "title": "claude"})),
                       button("Add another Claude account", "", "repeat", "Switch accounts mid-conversation without losing context", self.add_account),
                       "stretch")
        title.setAlignment(Qt.AlignmentFlag.AlignCenter)
        sub.setAlignment(Qt.AlignmentFlag.AlignCenter)
        w.setLayout(vbox("stretch", title, sub, act, "stretch", spacing=12))
        self._add(w)
        self._intro_shown = True

    def _render_transcript(self, events: list) -> None:
        self._clear()
        if not events:
            self._render_intro()
            return
        for ev in events:
            self.handle(ev, replay=True)
        self._flush_text(final=True)
        self._pinned = True

    def _flush_paint(self) -> None:
        if self.text_view:
            self.text_view.set_markdown(self.text_buf)

    def _flush_text(self, final: bool = False) -> None:
        self._paint.stop()
        if self.text_view:
            self.text_view.set_markdown(self.text_buf)
        if final:
            self.text_view = None
            self.text_buf = ""

    def _append_text(self, text: str) -> None:
        if not self.text_view:
            self.text_view = MarkdownView()
            self._add(self.text_view)
            self.text_buf = ""
        self.text_buf += text
        if not self._paint.isActive():
            self._paint.start()

    def _short(self, p: str) -> str:
        """A path relative to the session folder (macOS reports /var/… as /private/var/…)."""
        cwd = ((self.current or {}).get("cwd") or "").rstrip("/")
        for base in (cwd, "/private" + cwd):
            if cwd and p.startswith(base + "/"):
                return p[len(base) + 1:]
        return p

    def _summary(self, name: str, i: dict) -> str:
        s = self._short
        if name == "Read":
            return s(i.get("file_path", ""))
        if name == "Write":
            return f"{s(i.get('file_path', ''))} · {plural(len(str(i.get('content', '')).splitlines()), 'line')}"
        if name in ("Edit", "MultiEdit"):
            return s(i.get("file_path", ""))
        if name == "Bash":
            return f"{i.get('command')} — {i['description']}" if i.get("description") else str(i.get("command", ""))
        if name == "Glob":
            return f"{i.get('pattern')}{' in ' + s(i['path']) if i.get('path') else ''}"
        if name == "Grep":
            return f"{i.get('pattern')}{' (' + i['glob'] + ')' if i.get('glob') else ''}{' in ' + s(i['path']) if i.get('path') else ''}"
        if name == "WebFetch":
            return str(i.get("url", ""))
        if name == "WebSearch":
            return str(i.get("query", ""))
        if name in ("Task", "Agent"):
            return i.get("description") or i.get("subagent_type") or ""
        if name == "TodoWrite":
            return f"{len(i.get('todos') or [])} items"
        if name == "NotebookEdit":
            return s(i.get("notebook_path", ""))
        return json.dumps(i)[:140]

    @staticmethod
    def _body(name: str, i: dict) -> str:
        if name in ("Edit", "MultiEdit"):
            edits = (i.get("edits") or []) if name == "MultiEdit" else [i]
            lines = []
            for e in edits:
                lines += [f"- {ln}" for ln in str(e.get("old_string", "")).split("\n")]
                lines += [f"+ {ln}" for ln in str(e.get("new_string", "")).split("\n")]
            return "\n".join(lines)
        if name == "Write":
            return str(i.get("content", ""))[:4000]
        if name == "Bash":
            return f"$ {i.get('command', '')}"
        if name == "TodoWrite":
            marks = {"completed": "✓", "in_progress": "›"}
            return "\n".join(f"{marks.get(t.get('status'), '○')} {t.get('content')}" for t in i.get("todos") or [])
        return json.dumps(i, indent=2)[:4000]

    def handle(self, ev: dict, replay: bool = False) -> None:
        kind = ev.get("type")
        if kind == "user_prompt":
            self._flush_text(final=True)
            self._add(user_bubble(ev.get("text", "")))
        elif kind == "text":
            if not ev.get("parent"):
                self._append_text(ev.get("text", ""))
        elif kind == "assistant_text":
            if not ev.get("parent"):
                self._append_text(ev.get("text", ""))
                if replay:
                    self._flush_text(final=True)
        elif kind == "tool_use":
            self._flush_text(final=True)
            name, inp = ev.get("name", ""), ev.get("input") or {}
            card = ToolCard(name, self._summary(name, inp), self._body(name, inp), replay, bool(ev.get("parent")), diff=name in ("Edit", "MultiEdit"))
            self._add(card)
            self.cards[ev.get("id")] = card
        elif kind == "tool_result":
            card = self.cards.get(ev.get("toolUseId"))
            if card:
                card.set_result(ev.get("text") or "", bool(ev.get("isError")))
        elif kind == "result":
            self._flush_text(final=True)
            u = ev.get("usage") or {}
            tin = (u.get("input_tokens") or 0) + (u.get("cache_read_input_tokens") or 0) + (u.get("cache_creation_input_tokens") or 0)
            parts = [fmt_usd(ev.get("costUsd", 0)), f"{fmt_num(tin)} in · {fmt_num(u.get('output_tokens', 0))} out"]
            if u.get("cache_read_input_tokens"):
                parts.append(f"{fmt_num(u['cache_read_input_tokens'])} cached")
            parts += [fmt_ms(ev.get("durationMs")), f"{ev.get('numTurns', 0)} step{'' if ev.get('numTurns') == 1 else 's'}"]
            end = label("  ·  ".join(parts), "Hint")
            end.setToolTip("Exact cost and tokens reported by Claude Code")
            self._add(end)
            if ev.get("isError"):
                self._add(notice(ev.get("result") or "Claude Code reported an error.", "crit"))
            denials = ev.get("permissionDenials") or []
            if denials and not replay:
                tools = ", ".join(sorted({d.get("tool") for d in denials if d.get("tool")}))
                box = notice(f"Not allowed under the current permissions: {tools}.", "warn")
                box.layout().addWidget(button("Allow edits & retry", on=lambda: self.retry_with_mode("acceptEdits")))
                box.layout().addWidget(button("Auto mode & retry", on=lambda: self.retry_with_mode("auto")))
                self._add(box)
        elif kind == "account_switch":
            to = self.acct_label(ev.get("to"))
            self._add(notice(f"Switched to {to} — conversation carried over." if ev.get("carried") else f"Switched to {to}."))
        elif kind == "limit":
            alts = ev.get("alternatives") or []
            box = notice(f"{self.acct_label(ev.get('account'))} hit its usage limit.{'' if alts else ' Add another Claude account to keep going.'}", "warn")
            for a in alts[:2]:
                box.layout().addWidget(button(f"Continue on {a.get('label')}", on=lambda d=a["dir"]: self.switch_account(d, lambda: self.send("Continue where you left off."))))
            if not alts:
                box.layout().addWidget(button("Add account", on=self.add_account))
            self._add(box)
        elif kind == "agent_error":
            self._flush_text(final=True)
            self._add(notice(ev.get("message", "Error"), "crit"))
        elif kind == "stopped":
            self._flush_text(final=True)
            self._add(notice("Stopped."))

    def retry_with_mode(self, mode: str) -> None:
        if not self.current:
            return
        self._select(self.mode, mode)
        self.api.patch(f"/api/claude/sessions/{self.current['id']}", {"permissionMode": mode}).ok(
            lambda d: (self.current.update(d["session"]), self.send("Permissions updated — please continue with the task.")))

    # ── composer options ────────────────────────────────────────────────────
    def _patch(self, body: dict) -> None:
        if not self.current:
            return
        self.api.patch(f"/api/claude/sessions/{self.current['id']}", body).ok(lambda d: self.current and self.current.update(d["session"]))

    def _mode_picked(self, _i: int) -> None:
        mode = self.mode.currentData()
        if mode == "bypassPermissions":
            ok = QMessageBox.warning(self, "Give Claude Code full access?",
                                     "Every tool — including shell commands — runs without asking. Use only in a folder you are happy to have changed.",
                                     QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.Cancel) == QMessageBox.StandardButton.Yes
            if not ok:
                self._select(self.mode, (self.current or {}).get("permissionMode") or "acceptEdits")
                return
        self.settings.setValue("claude/mode", mode)
        self._patch({"permissionMode": mode})

    def _model_picked(self, _i: int) -> None:
        self.settings.setValue("claude/model", self.model.currentData())
        self._patch({"model": self.model.currentData()})

    # ── sending ─────────────────────────────────────────────────────────────
    def send(self, text: str) -> None:
        if self.stream:
            return
        if not self.installed():
            self.toast.emit("Claude Code is not installed on this computer.", "warn")
            return
        if self.current:
            self._run(text)
            return
        proj = self.state.project
        cwd = proj["folderPath"] if proj else QFileDialog.getExistingDirectory(self, "Which folder should Claude Code work in?")
        if not cwd:
            self.composer.edit.setPlainText(text)
            return
        body = {"projectId": proj and proj["id"], "cwd": cwd, "title": text[:60],
                "model": self.model.currentData(), "permissionMode": self.mode.currentData()}

        def created(d):
            self.current = d["session"]
            self.settings.setValue("claude/session", self.current["id"])
            self._clear()
            self._paint_head()
            self.load_sessions()
            self._run(text)
        self.api.post("/api/claude/sessions", body).ok(created).err(lambda e: self.toast.emit(str(e), "crit"))

    def _run(self, text: str) -> None:
        if self._intro_shown:
            self._clear()
        self._pinned = True
        self.composer.set_busy(True)
        self.status.emit(f"Claude Code working in {self.current.get('title')}", "busy")
        s = self.api.stream(f"/api/claude/sessions/{self.current['id']}/messages", {"prompt": text})
        self.stream = s

        def on_event(ev: dict) -> None:
            if ev.get("type") == "turn_done":
                self.current = {**self.current, **(ev.get("session") or {})}
                self._paint_head()
            elif ev.get("type") == "rate_limit":
                self.info["rateLimit"] = ev.get("info")
            elif ev.get("type") != "heartbeat":
                self.handle(ev)
        s.event.connect(on_event)
        s.finished.connect(self._turn_over)
        s.failed.connect(lambda e: (None if getattr(e, "status", 0) == 499 else self.handle({"type": "agent_error", "message": str(e)}), self._turn_over()))

    def _turn_over(self) -> None:
        if not self.stream:
            return
        self.stream = None
        self._flush_text(final=True)
        self.composer.set_busy(False)
        self.status.emit("Claude Code", "ok")
        self.load_sessions()
        self.load_accounts()
        self.usage_changed.emit()

    def stop(self) -> None:
        # Stopping is explicit: a dropped connection leaves the turn running on the server.
        if self.current:
            self.api.post(f"/api/claude/sessions/{self.current['id']}/stop", {})

    def five_hour(self) -> float | None:
        rl = next((a.get("limits") for a in self.accounts if a.get("limits")), None) or self.info.get("rateLimit")
        w = ((rl or {}).get("unifiedWindows") or {}).get("five_hour") or {}
        u = w.get("utilization")
        return float(u) if isinstance(u, (int, float)) else None
