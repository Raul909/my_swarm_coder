"""Chat: Simple (one model, fastest answer) and Multi-agent (planner → agents →
critic → aggregator), streamed, with exact-or-estimated token stats on every answer."""

from __future__ import annotations

from PySide6.QtCore import QEvent, QSettings, Qt, QTimer, Signal
from PySide6.QtWidgets import (QCheckBox, QComboBox, QFrame, QHBoxLayout, QListWidget, QListWidgetItem,
                               QPlainTextEdit, QPushButton, QScrollArea, QSizePolicy, QSplitter, QToolButton, QVBoxLayout,
                               QWidget)

from . import theme
from .icons import icon
from .widgets import (MarkdownView, Segmented, button, clear, fmt_int, fmt_ms, fmt_num, fmt_usd, hbox, label, side_list,
                      vbox)

STAGE_ICONS = {"planning": "list", "knowledge": "layers", "research": "globe", "coding": "wrench", "math": "brain",
               "critic": "check", "aggregating": "layers", "cache": "zap", "revision": "repeat"}


class Composer(QFrame):
    submitted = Signal(str)
    stop_requested = Signal()

    def __init__(self, placeholder: str):
        super().__init__()
        self.setObjectName("Composer")
        self.edit = QPlainTextEdit()
        self.edit.setPlaceholderText(placeholder)
        self.edit.setTabChangesFocus(True)
        self.edit.setFixedHeight(46)
        # Fixed, not Expanding: an expanding editor makes the whole composer claim half the window.
        self.edit.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        self.edit.installEventFilter(self)
        self.edit.textChanged.connect(self._grow)
        self.send = QPushButton()
        self.send.setObjectName("Send")
        self.send.setFixedSize(32, 32)
        self.send.setCursor(Qt.CursorShape.PointingHandCursor)
        self.send.clicked.connect(self._click)
        self.busy = False
        self.bar = QHBoxLayout()
        self.bar.setContentsMargins(8, 0, 8, 8)
        self.bar.setSpacing(6)
        lay = QVBoxLayout(self)
        lay.setContentsMargins(4, 4, 4, 0)
        lay.setSpacing(2)
        lay.addWidget(self.edit)
        lay.addLayout(self.bar)
        self.set_busy(False)

    def add_control(self, w) -> None:
        self.bar.addWidget(w)

    def finish_bar(self) -> None:
        self.bar.addStretch(1)
        self.bar.addWidget(self.send)

    def eventFilter(self, obj, ev) -> bool:
        if obj is self.edit and ev.type() == QEvent.Type.KeyPress:
            if ev.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter) and not ev.modifiers() & Qt.KeyboardModifier.ShiftModifier:
                if not self.busy:
                    self._submit()
                return True
            if ev.key() == Qt.Key.Key_Escape and self.busy:
                self.stop_requested.emit()
                return True
        return False

    def _grow(self) -> None:
        doc_h = self.edit.document().size().height() * self.edit.fontMetrics().lineSpacing()
        self.edit.setFixedHeight(int(min(220, max(46, doc_h + 18))))
        self.send.setEnabled(self.busy or bool(self.edit.toPlainText().strip()))

    def _click(self) -> None:
        if self.busy:
            self.stop_requested.emit()
        else:
            self._submit()

    def _submit(self) -> None:
        text = self.edit.toPlainText().strip()
        if not text:
            return
        self.edit.clear()
        self.submitted.emit(text)

    def set_busy(self, busy: bool) -> None:
        self.busy = busy
        t = theme.current()
        self.send.setProperty("stop", "true" if busy else "false")
        self.send.style().unpolish(self.send)
        self.send.style().polish(self.send)
        self.send.setIcon(icon("stop" if busy else "send", t.text if busy else t.accent_ink, 16))
        self.send.setToolTip("Stop (Esc)" if busy else "Send (Enter)")
        self.send.setEnabled(busy or bool(self.edit.toPlainText().strip()))


class AssistantMessage(QWidget):
    def __init__(self, route: str = ""):
        super().__init__()
        t = theme.current()
        self.head = label(route, "Muted")
        self.thinking_btn = QToolButton()
        self.thinking_btn.setText("Thinking…")
        self.thinking_btn.setIcon(icon("brain", t.text3, 14))
        self.thinking_btn.setToolButtonStyle(Qt.ToolButtonStyle.ToolButtonTextBesideIcon)
        self.thinking_btn.setAutoRaise(True)
        self.thinking_btn.setCheckable(True)
        self.thinking_btn.hide()
        self.thinking = label("", "Muted", wrap=True, selectable=True)
        self.thinking.hide()
        self.thinking_btn.toggled.connect(self.thinking.setVisible)
        self.body = MarkdownView()
        self.meta = label("", "Hint", wrap=True)
        lay = vbox(self.head, self.thinking_btn, self.thinking, self.body, self.meta, spacing=6)
        self.setLayout(lay)
        self.text = ""
        self.think_text = ""

    def set_route(self, text: str) -> None:
        self.head.setText(text)

    def add_thinking(self, chunk: str) -> None:
        self.think_text += chunk
        self.thinking_btn.show()
        self.thinking.setText(self.think_text[-4000:])

    def end_thinking(self, tokens: int) -> None:
        self.thinking_btn.setText(f"Thought for {fmt_int(tokens)} tokens")

    def render(self) -> None:
        self.body.set_markdown(self.text)


def user_bubble(text: str) -> QWidget:
    frame = QFrame()
    frame.setObjectName("UserBubble")
    lb = label(text, wrap=True, selectable=True)
    inner = QVBoxLayout(frame)
    inner.setContentsMargins(12, 8, 12, 8)
    inner.addWidget(lb)
    frame.setMaximumWidth(620)
    w = QWidget()
    w.setLayout(hbox("stretch", frame))
    return w


def notice(text: str, kind: str = "") -> QWidget:
    frame = QFrame()
    frame.setObjectName({"warn": "NoticeWarn", "crit": "NoticeCrit"}.get(kind, "Notice"))
    t = theme.current()
    ic = label()
    ic.setPixmap(icon("alert" if kind in ("warn", "crit") else "info", {"warn": t.warning, "crit": t.critical}.get(kind, t.series1), 15).pixmap(15, 15))
    frame.setLayout(hbox(ic, label(text, wrap=True, selectable=True), spacing=8, margins=(10, 8, 10, 8)))
    frame.layout().setStretch(1, 1)
    return frame


def stats_line(s: dict | None, provider: str = "", model: str = "", cached: bool = False, partial: bool = False) -> str:
    parts = []
    if cached:
        parts.append("from cache")
    if partial:
        parts.append("partial — provider dropped mid-answer")
    if s:
        if s.get("promptTokens") or s.get("completionTokens"):
            approx = "" if s.get("exact") else "≈"
            parts.append(f"{approx}{fmt_int(s.get('promptTokens'))} in · {fmt_int(s.get('completionTokens'))} out")
        elif s.get("totalTokens"):
            parts.append(f"{fmt_num(s['totalTokens'])} tokens")
        if s.get("reasoningTokens"):
            parts.append(f"{fmt_int(s['reasoningTokens'])} thinking")
        if s.get("ttftMs"):
            parts.append(f"{fmt_ms(s['ttftMs'])} first token")
        if s.get("tps"):
            parts.append(f"{fmt_int(s['tps'])} tok/s")
        if s.get("costUsd"):
            parts.append(fmt_usd(s["costUsd"]))
        if s.get("failovers"):
            parts.append(f"{s['failovers']} failover{'s' if s['failovers'] != 1 else ''}")
    if provider and not cached:
        parts.append(f"{provider} · {model}")
    return "  ·  ".join(parts)


class ChatView(QWidget):
    status = Signal(str, str)          # text, state (ok|busy|err)
    usage_changed = Signal()
    open_keys = Signal()

    def __init__(self, api, app_state):
        super().__init__()
        self.api = api
        self.state = app_state
        self.settings = QSettings()
        self.mode = self.settings.value("chat/mode", "simple")
        self.stream = None
        self.current: AssistantMessage | None = None
        self.chat_id: str | None = None
        self._welcome_shown = False
        self._paint = QTimer(self, singleShot=True, interval=50, timeout=self._paint_now)

        # Chats list
        self.chat_list = QListWidget()
        side_list(self.chat_list)
        self.chat_list.itemClicked.connect(self._pick_chat)
        new_chat = button("New chat", "ghost", "plus", on=self.new_chat)
        left = QWidget()
        left.setLayout(vbox(hbox(label("CHATS", "SectionTitle"), "stretch", new_chat), self.chat_list, margins=(10, 10, 6, 10)))
        left.setMinimumWidth(190)

        # Transcript
        self.inner = QWidget()
        self.msgs = QVBoxLayout(self.inner)
        self.msgs.setContentsMargins(22, 18, 22, 12)
        self.msgs.setSpacing(14)
        self.msgs.addStretch(1)
        self.scroll = QScrollArea()
        self.scroll.setWidgetResizable(True)
        self.scroll.setWidget(self.inner)
        self.scroll.setFrameShape(QFrame.Shape.NoFrame)
        self.scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)   # content wraps
        self.scroll.verticalScrollBar().rangeChanged.connect(self._autoscroll)
        self._pinned = True
        self.scroll.verticalScrollBar().valueChanged.connect(self._track_pin)

        # Composer
        self.composer = Composer("Ask anything, or describe what to build…")
        self.composer.submitted.connect(self.send)
        self.composer.stop_requested.connect(self.stop)
        self.seg = Segmented([("simple", "Simple"), ("moa", "Multi-agent")], self.mode, self._set_mode)
        self.fast = QCheckBox("Fast")
        self.fast.setToolTip("Fast multi-agent: smaller models, shorter budgets")
        self.fast.setVisible(self.mode == "moa")
        self.model = QComboBox()
        self.model.setMinimumWidth(240)
        self.model.currentIndexChanged.connect(lambda _: self.settings.setValue("chat/model", self.model.currentData()))
        self.composer.add_control(self.seg)
        self.composer.add_control(self.fast)
        self.composer.add_control(self.model)
        self.composer.finish_bar()
        self.ctx = label("Context —", "Hint")

        right = QWidget()
        right.setLayout(vbox(self.scroll, vbox(self.composer, hbox(self.ctx, "stretch", label("Enter send · Shift+Enter newline", "Hint")), spacing=4, margins=(18, 4, 18, 12)), spacing=0))
        split = QSplitter()
        split.addWidget(left)
        split.addWidget(right)
        split.setStretchFactor(1, 1)
        split.setSizes([220, 900])
        self.setLayout(vbox(split))

    # ── data ───────────────────────────────────────────────────────────────
    def load_models(self) -> None:
        def got(d):
            keep = self.settings.value("chat/model", "auto")
            self.model.blockSignals(True)
            self.model.clear()
            self.model.addItem("Auto — best available", "auto")
            self.windows = {}
            for p in d.get("providers", []):
                self.model.insertSeparator(self.model.count())
                for m in p.get("models", []):
                    self.model.addItem(f"{p['name']} · {m['id']}{' (unavailable)' if m.get('locked') else ''}", m["value"])
                    if m.get("ctx"):
                        self.windows[m["value"]] = m["ctx"]
            i = self.model.findData(keep)
            self.model.setCurrentIndex(i if i >= 0 else 0)
            self.model.blockSignals(False)
        self.api.get("/api/models").ok(got)

    def load_chats(self) -> None:
        proj = self.state.project
        self.chat_list.clear()
        if not proj:
            it = QListWidgetItem(icon("chat", theme.current().text3, 14), "Conversation (no project)")
            self.chat_list.addItem(it)
            it.setSelected(True)
            self.chat_id = None
            self.show_history()
            return

        def got(d):
            chats = sorted(d.get("chats", []), key=lambda c: c.get("updatedAt") or 0, reverse=True)
            if self.chat_id not in [c["id"] for c in chats]:
                self.chat_id = chats[0]["id"] if chats else None
            for c in chats:
                it = QListWidgetItem(icon("chat", theme.current().text3, 14), c.get("title") or "Untitled")
                it.setData(Qt.ItemDataRole.UserRole, c["id"])
                it.setToolTip(f"{c.get('messageCount', 0)} messages")
                self.chat_list.addItem(it)
                if c["id"] == self.chat_id:
                    it.setSelected(True)
            self.show_history()
        self.api.get(f"/api/projects/{proj['id']}/chats").ok(got)

    def _pick_chat(self, item) -> None:
        cid = item.data(Qt.ItemDataRole.UserRole)
        if cid:
            self.chat_id = cid
            self.show_history()

    def new_chat(self) -> None:
        proj = self.state.project
        if not proj:
            self.api.post("/api/session", {"mode": "simple", "model": "auto"}).ok(lambda d: (self.state.set_session(d["session"]["id"]), self.show_history()))
            return
        self.api.post(f"/api/projects/{proj['id']}/chats", {"title": "New chat"}).ok(lambda d: (setattr(self, "chat_id", d["chat"]["id"]), self.load_chats()))

    def headers(self) -> dict:
        proj = self.state.project
        if proj and self.chat_id:
            return {"x-project-id": proj["id"], "x-chat-id": self.chat_id}
        if self.state.session_id:
            return {"x-session-id": self.state.session_id}
        return {}

    def show_history(self) -> None:
        if self.stream:
            return
        proj = self.state.project
        if proj and self.chat_id:
            call = self.api.get(f"/api/projects/{proj['id']}/chats/{self.chat_id}")
            call.ok(lambda d: self._render_history(d["chat"].get("history", [])))
        elif not proj and self.state.session_id:
            self.api.get(f"/api/session/{self.state.session_id}").ok(lambda d: self._render_history(d["session"].get("history", []))).err(lambda e: self._render_history([]))
        else:
            self._render_history([])

    def _clear(self) -> None:
        clear(self.msgs)
        self.msgs.addStretch(1)
        self._welcome_shown = False

    def _add(self, w) -> None:
        self.msgs.insertWidget(self.msgs.count() - 1, w)

    def _render_history(self, history: list) -> None:
        self._clear()
        msgs = [m for m in history if m.get("role") in ("user", "assistant")]
        if not msgs:
            self._add(self._welcome())
            self._welcome_shown = True
            return
        for m in msgs:
            if m["role"] == "user":
                self._add(user_bubble(m.get("content", "")))
            else:
                a = AssistantMessage(f"{m.get('provider') or ''} · {m.get('model') or ''}" if m.get("provider") else "")
                a.text = m.get("content", "")
                a.render()
                a.meta.setText(stats_line({"totalTokens": m.get("tokens")} if m.get("tokens") else None, m.get("provider", ""), m.get("model", ""), m.get("cached", False), m.get("partial", False)))
                self._add(a)
        self._pinned = True

    def _welcome(self) -> QWidget:
        proj = self.state.project
        w = QWidget()
        title = label(f"What should we build{' in ' + proj['name'] if proj else ''}?", "H1")
        title.setAlignment(Qt.AlignmentFlag.AlignCenter)
        sub = label("Auto routes each request to the fastest healthy model you have keys for and fails over when one is down.", "Muted", wrap=True)
        sub.setAlignment(Qt.AlignmentFlag.AlignCenter)
        keys = button("Add an API key", "", "key", on=self.open_keys.emit)
        w.setLayout(vbox("stretch", title, sub, hbox("stretch", keys, "stretch"), "stretch", spacing=12))
        return w

    # ── sending ────────────────────────────────────────────────────────────
    def _set_mode(self, mode: str) -> None:
        self.mode = mode
        self.settings.setValue("chat/mode", mode)
        self.fast.setVisible(mode == "moa")

    def _track_pin(self, v: int) -> None:
        sb = self.scroll.verticalScrollBar()
        self._pinned = sb.maximum() - v < 80

    def _autoscroll(self, _min, mx) -> None:
        if self._pinned:
            self.scroll.verticalScrollBar().setValue(mx)

    def send(self, text: str) -> None:
        if self.stream:
            return
        if self._welcome_shown:
            self._clear()
        proj = self.state.project
        if proj and not self.chat_id:
            title = text[:48] + ("…" if len(text) > 48 else "")
            self.api.post(f"/api/projects/{proj['id']}/chats", {"title": title}).ok(lambda d: (setattr(self, "chat_id", d["chat"]["id"]), self._send(text)))
            return
        self._send(text)

    def _send(self, text: str) -> None:
        self._add(user_bubble(text))
        self._pinned = True
        self.composer.set_busy(True)
        self.current = AssistantMessage("…")
        self._add(self.current)
        if self.mode == "moa":
            self._run_moa(text)
        else:
            self._run_simple(text)

    def _paint_now(self) -> None:
        if self.current:
            self.current.render()

    def _run_simple(self, text: str) -> None:
        self.status.emit("Routing…", "busy")
        msg = self.current
        route = {}
        s = self.api.stream("/api/chat/stream", {"message": text, "mode": "simple", "model": self.model.currentData() or "auto"}, self.headers())
        self.stream = s

        def on_event(ev: dict) -> None:
            kind = ev.get("type")
            if kind == "meta":
                route.update(provider=ev.get("provider"), model=ev.get("model"))
                msg.set_route("cache" if ev.get("cached") else f"{ev.get('provider')} · {ev.get('model')}")
                self.status.emit(f"{ev.get('provider')} · {ev.get('model')}", "busy")
            elif kind == "reasoning_token":
                msg.add_thinking(ev.get("content", ""))
            elif kind == "reasoning_end":
                msg.end_thinking(ev.get("totalReasoningTokens") or len(msg.think_text) // 4)
            elif kind == "chunk":
                msg.text += ev.get("content", "")
                if not self._paint.isActive():
                    self._paint.start()
            elif kind == "info":
                self._add_before(msg, notice(ev.get("message", ""), "warn"))
            elif kind == "done":
                st = ev.get("stats") or {}
                msg.render()
                msg.meta.setText(stats_line(st, ev.get("provider") or route.get("provider", ""), ev.get("model") or route.get("model", ""), ev.get("cached", False), ev.get("partial", False)))
                self.status.emit(f"{ev.get('provider') or route.get('provider')} · {ev.get('model') or route.get('model')}", "ok")
                if st.get("promptTokens"):
                    ctx = getattr(self, "windows", {}).get(f"{route.get('provider')}::{route.get('model')}") or (200000 if route.get("provider") == "claude" else 32768)
                    self.ctx.setText(f"Context {fmt_num(st['promptTokens'])} / {fmt_num(ctx)}")
            elif kind == "error" or ev.get("error"):
                msg.setVisible(False)
                self._add(notice(ev.get("error", "Request failed"), "crit"))
                self.status.emit("Request failed", "err")
                if ev.get("code") == "NO_PROVIDER":
                    self.open_keys.emit()

        s.event.connect(on_event)
        s.finished.connect(self._done)
        s.failed.connect(self._failed)

    def _run_moa(self, text: str) -> None:
        self.status.emit("Multi-agent pipeline…", "busy")
        msg = self.current
        msg.set_route("multi-agent pipeline")
        stages = QWidget()
        stage_lay = vbox(spacing=3)
        stages.setLayout(stage_lay)
        self._add_before(msg, stages)
        t = theme.current()

        def add_stage(stage, message, model=None):
            ic = label()
            ic.setPixmap(icon(STAGE_ICONS.get(stage, "info"), t.text3, 14).pixmap(14, 14))
            stage_lay.addLayout(hbox(ic, label(stage.capitalize(), "H3"), label(message or "", wrap=True), label(model or "", "Hint"), "stretch", spacing=6))

        s = self.api.stream("/api/moa/stream", {"message": text, "model": self.model.currentData() or "auto", "speed": "fast" if self.fast.isChecked() else "quality"}, self.headers())
        self.stream = s

        def on_event(ev: dict) -> None:
            kind = ev.get("type")
            if kind == "moa_status":
                add_stage(ev.get("stage", ""), ev.get("message"), ev.get("model"))
            elif kind == "moa_plan":
                add_stage("planning", f"{len(ev.get('tasks') or [])} tasks planned")
            elif kind == "moa_notice":
                add_stage(ev.get("stage") or "notice", ev.get("message"))
            elif kind == "moa_final_chunk":
                msg.text += ev.get("content", "")
                if not self._paint.isActive():
                    self._paint.start()
            elif kind == "moa_done":
                if not msg.text:
                    msg.text = ev.get("finalResult") or ""
                msg.render()
                st = ev.get("stats") or {}
                msg.meta.setText(stats_line(st, "multi-agent", f"{ev.get('taskCount', 0)} tasks · {fmt_ms(ev.get('elapsedMs'))}", ev.get("cached", False)))
                self.status.emit(f"multi-agent · {ev.get('taskCount', 0)} tasks", "ok")
            elif kind == "moa_error":
                self._add(notice(f"Pipeline error: {ev.get('error')}", "crit"))

        s.event.connect(on_event)
        s.finished.connect(self._done)
        s.failed.connect(self._failed)

    def _add_before(self, anchor: QWidget, w: QWidget) -> None:
        i = self.msgs.indexOf(anchor)
        self.msgs.insertWidget(i if i >= 0 else self.msgs.count() - 1, w)

    def _done(self) -> None:
        self.stream = None
        self.composer.set_busy(False)
        if self.current and self.current.text:
            self.current.render()
        self.current = None
        self.usage_changed.emit()
        if self.state.project:
            QTimer.singleShot(300, self.load_chats)

    def _failed(self, err) -> None:
        if getattr(err, "status", 0) == 499:
            if self.current:
                self.current.text = self.current.text or "_Stopped._"
                self.current.render()
                self.current.meta.setText("stopped — the provider request was cancelled too")
            self.status.emit("Stopped", "ok")
        else:
            self._add(notice(str(err), "crit"))
            self.status.emit("Request failed", "err")
        self.stream = None
        self.composer.set_busy(False)
        self.current = None
        self.usage_changed.emit()

    def stop(self) -> None:
        if self.stream:
            self.stream.abort()
