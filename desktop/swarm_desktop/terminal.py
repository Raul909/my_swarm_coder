"""A native terminal widget: the server's PTY over a WebSocket, a VT100/xterm screen
model (pyte) and QPainter rendering. Real shells, real Claude Code — not an emulation
of one.

Wire protocol (server/terminal/manager.js):
  server → client   o<output>   r<replay>   x{"exit":code}
  client → server   i<input>    s<cols>,<rows>   p
"""

from __future__ import annotations

import json
import sys

import pyte
from PySide6.QtCore import QEvent, QRectF, QSize, Qt, QTimer, QUrl, Signal
from PySide6.QtGui import QColor, QFont, QFontMetricsF, QGuiApplication, QKeyEvent, QPainter
from PySide6.QtNetwork import QNetworkRequest
from PySide6.QtWebSockets import QWebSocket
from PySide6.QtWidgets import QHBoxLayout, QStackedWidget, QTabBar, QToolButton, QVBoxLayout, QWidget

from . import theme
from .icons import icon

MAC = sys.platform == "darwin"
DECCKM = 1 << 5          # application cursor keys (vim, Claude Code's TUI)
BRACKETED_PASTE = 2004 << 5

ANSI_DARK = {
    "black": "#1a1a19", "red": "#f07178", "green": "#a5d6a7", "brown": "#ffcb6b", "yellow": "#ffcb6b",
    "blue": "#82aaff", "magenta": "#c792ea", "cyan": "#80cbc4", "white": "#c3c2b7",
    "brightblack": "#6f6e69", "brightred": "#ff8a8f", "brightgreen": "#c3e88d", "brightbrown": "#ffe082",
    "brightyellow": "#ffe082", "brightblue": "#a5c3ff", "brightmagenta": "#ddb4f6", "brightcyan": "#a7e4dc", "brightwhite": "#ffffff",
}
ANSI_LIGHT = {
    "black": "#1d1d1b", "red": "#c62828", "green": "#2e7d32", "brown": "#8a6100", "yellow": "#8a6100",
    "blue": "#1c5cab", "magenta": "#8e3fa5", "cyan": "#00796b", "white": "#c3c2b7",
    "brightblack": "#6f6e69", "brightred": "#d84343", "brightgreen": "#3f8f2f", "brightbrown": "#a77400",
    "brightyellow": "#a77400", "brightblue": "#2a78d6", "brightmagenta": "#a352c2", "brightcyan": "#0f8f80", "brightwhite": "#0b0b0b",
}

KEYMAP = {
    Qt.Key.Key_Return: "\r", Qt.Key.Key_Enter: "\r", Qt.Key.Key_Backspace: "\x7f", Qt.Key.Key_Tab: "\t",
    Qt.Key.Key_Backtab: "\x1b[Z", Qt.Key.Key_Escape: "\x1b", Qt.Key.Key_Home: "\x1b[H", Qt.Key.Key_End: "\x1b[F",
    Qt.Key.Key_PageUp: "\x1b[5~", Qt.Key.Key_PageDown: "\x1b[6~", Qt.Key.Key_Delete: "\x1b[3~", Qt.Key.Key_Insert: "\x1b[2~",
    Qt.Key.Key_F1: "\x1bOP", Qt.Key.Key_F2: "\x1bOQ", Qt.Key.Key_F3: "\x1bOR", Qt.Key.Key_F4: "\x1bOS",
    Qt.Key.Key_F5: "\x1b[15~", Qt.Key.Key_F6: "\x1b[17~", Qt.Key.Key_F7: "\x1b[18~", Qt.Key.Key_F8: "\x1b[19~",
    Qt.Key.Key_F9: "\x1b[20~", Qt.Key.Key_F10: "\x1b[21~", Qt.Key.Key_F11: "\x1b[23~", Qt.Key.Key_F12: "\x1b[24~",
}
ARROWS = {Qt.Key.Key_Up: "A", Qt.Key.Key_Down: "B", Qt.Key.Key_Right: "C", Qt.Key.Key_Left: "D"}


class TerminalWidget(QWidget):
    exited = Signal(object)
    title_changed = Signal(str)

    def __init__(self, api, info: dict, parent=None):
        super().__init__(parent)
        self.api = api
        self.info = info
        self.term_id = info["id"]
        self.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.setAttribute(Qt.WidgetAttribute.WA_OpaquePaintEvent)
        self.setAttribute(Qt.WidgetAttribute.WA_InputMethodEnabled)
        self.setMouseTracking(False)
        self.font_ = theme.mono_font(12.5)
        fm = QFontMetricsF(self.font_)
        self.cw = fm.horizontalAdvance("M")
        self.ch = max(fm.height(), fm.lineSpacing()) + 1
        self.ascent = fm.ascent()
        self.cols, self.rows = int(info.get("cols") or 100), int(info.get("rows") or 28)
        self.screen = pyte.HistoryScreen(self.cols, self.rows, history=5000, ratio=0.5)
        self.stream = pyte.Stream(self.screen)
        self.scroll = 0
        self.sel: tuple[tuple[int, int], tuple[int, int]] | None = None
        self._sel_anchor = None
        self.exited_code = None
        self._dirty = QTimer(self, singleShot=True, interval=12, timeout=self.update)
        self._retries = 0
        self.ws = QWebSocket()
        self.ws.textMessageReceived.connect(self._on_message)
        self.ws.connected.connect(self._on_connected)
        self.ws.disconnected.connect(self._on_disconnected)
        self._connect()

    # ── wire ───────────────────────────────────────────────────────────────
    def _connect(self) -> None:
        req = QNetworkRequest(QUrl(self.api.ws_url(f"/ws/terminal/{self.term_id}")))
        if self.api.token:
            req.setRawHeader(b"Authorization", f"Bearer {self.api.token}".encode())
        self.ws.open(req)

    def _on_connected(self) -> None:
        self._retries = 0
        self.ws.sendTextMessage(f"s{self.cols},{self.rows}")

    def _on_disconnected(self) -> None:
        raw = self.ws.closeCode()
        code = raw.value if hasattr(raw, "value") else int(raw)
        if self.exited_code is not None or code == 4404:
            if self.exited_code is None:
                self._feed("\r\n\x1b[2m[terminal ended]\x1b[0m\r\n")
            return
        self._retries += 1
        if self._retries <= 8:
            QTimer.singleShot(min(8000, 400 * 2 ** self._retries), self._connect)

    def _on_message(self, msg: str) -> None:
        if not msg:
            return
        kind, body = msg[0], msg[1:]
        if kind in ("o", "r"):
            self._feed(body)
        elif kind == "x":
            try:
                self.exited_code = json.loads(body).get("exit")
            except ValueError:
                self.exited_code = -1
            self._feed(f"\r\n\x1b[2m[process exited{'' if self.exited_code is None else f' with code {self.exited_code}'} — press any key to close]\x1b[0m\r\n")
            self.exited.emit(self.exited_code)

    def _feed(self, text: str) -> None:
        self.stream.feed(text)
        if self.screen.title:
            self.title_changed.emit(self.screen.title)
        if not self._dirty.isActive():
            self._dirty.start()

    def send(self, data: str) -> None:
        if self.ws.isValid():
            self.ws.sendTextMessage("i" + data)

    def close_terminal(self) -> None:
        self.exited_code = self.exited_code if self.exited_code is not None else 0
        self.ws.close()
        self.api.delete(f"/api/terminals/{self.term_id}")

    # ── geometry ───────────────────────────────────────────────────────────
    @staticmethod
    def grid_for(width: int, height: int) -> tuple[int, int]:
        """Columns × rows that fit a widget of this size — the PTY is spawned at exactly this,
        so the shell never draws its first prompt at the wrong width (zsh's stray "%")."""
        fm = QFontMetricsF(theme.mono_font(12.5))
        cw, ch = fm.horizontalAdvance("M"), max(fm.height(), fm.lineSpacing()) + 1
        return max(20, int((width - 12) // cw)), max(4, int((height - 8) // ch))

    def resizeEvent(self, e) -> None:
        cols, rows = self.grid_for(self.width(), self.height())
        if (cols, rows) != (self.cols, self.rows):
            self.cols, self.rows = cols, rows
            self.screen.resize(rows, cols)
            if self.ws.isValid():
                self.ws.sendTextMessage(f"s{cols},{rows}")
        super().resizeEvent(e)

    def sizeHint(self) -> QSize:
        return QSize(800, 260)

    # ── painting ───────────────────────────────────────────────────────────
    def _color(self, value: str, default: str, light: bool) -> QColor:
        if not value or value == "default":
            return QColor(default)
        table = ANSI_LIGHT if light else ANSI_DARK
        if value in table:
            return QColor(table[value])
        if len(value) == 6:
            return QColor("#" + value)
        return QColor(default)

    def _visible_rows(self):
        buf = [self.screen.buffer[y] for y in range(self.screen.lines)]
        if self.scroll <= 0:
            return buf
        hist = list(self.screen.history.top)
        combined = hist + buf
        start = max(0, len(combined) - self.screen.lines - self.scroll)
        return combined[start:start + self.screen.lines]

    def paintEvent(self, e) -> None:
        t = theme.current()
        light = t.name == "light"
        p = QPainter(self)
        p.fillRect(self.rect(), QColor(t.bg))
        p.setFont(self.font_)
        fg_default, bg_default = t.text, t.bg
        ox, oy = 10, 4
        rows = self._visible_rows()
        bold_font = QFont(self.font_)
        bold_font.setBold(True)
        sel = self._normalized_sel()
        for y, line in enumerate(rows):
            x = 0
            run_text, run_style, run_x = "", None, 0
            cols = self.screen.columns

            def flush():
                if not run_text:
                    return
                fg, bg, bold, ital, under, rev = run_style
                fgc = self._color(fg, fg_default, light)
                bgc = self._color(bg, bg_default, light)
                if rev:
                    fgc, bgc = bgc, fgc
                rect = QRectF(ox + run_x * self.cw, oy + y * self.ch, len(run_text) * self.cw, self.ch)
                if bgc != QColor(bg_default):
                    p.fillRect(rect, bgc)
                p.setFont(bold_font if bold else self.font_)
                p.setPen(fgc)
                p.drawText(QRectF(rect.x(), rect.y(), rect.width() + self.cw, rect.height()), Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter, run_text)
                if under:
                    p.drawLine(int(rect.left()), int(rect.bottom() - 2), int(rect.right()), int(rect.bottom() - 2))

            while x < cols:
                ch = line[x]
                style = (ch.fg, ch.bg, ch.bold, ch.italics, ch.underscore, ch.reverse)
                if style != run_style:
                    flush()
                    run_text, run_style, run_x = "", style, x
                run_text += ch.data or " "
                x += 1
            flush()
            if sel:
                (sy, sx), (ey, ex) = sel
                if sy <= y <= ey:
                    a = sx if y == sy else 0
                    b = ex if y == ey else cols
                    p.fillRect(QRectF(ox + a * self.cw, oy + y * self.ch, (b - a) * self.cw, self.ch), QColor(t.selection).darker(100) if not light else QColor(t.selection))
        # Cursor (only when looking at the live screen)
        if self.scroll == 0 and not self.screen.cursor.hidden and self.exited_code is None:
            cx, cy = self.screen.cursor.x, self.screen.cursor.y
            rect = QRectF(ox + cx * self.cw, oy + cy * self.ch, self.cw, self.ch)
            if self.hasFocus():
                c = QColor(t.accent)
                c.setAlpha(200)
                p.fillRect(rect, c)
                ch = self.screen.buffer[cy][cx].data if cx < self.screen.columns else " "
                p.setPen(QColor(t.bg))
                p.setFont(self.font_)
                p.drawText(rect, Qt.AlignmentFlag.AlignCenter, ch or " ")
            else:
                p.setPen(QColor(t.accent))
                p.drawRect(rect.adjusted(0.5, 0.5, -0.5, -0.5))

    # ── selection & clipboard ──────────────────────────────────────────────
    def _cell_at(self, pos) -> tuple[int, int]:
        x = int((pos.x() - 10) // self.cw)
        y = int((pos.y() - 4) // self.ch)
        return max(0, min(self.screen.lines - 1, y)), max(0, min(self.screen.columns, x))

    def _normalized_sel(self):
        if not self.sel:
            return None
        a, b = self.sel
        return (a, b) if a <= b else (b, a)

    def mousePressEvent(self, e) -> None:
        self.setFocus()
        self._sel_anchor = self._cell_at(e.position())
        self.sel = None
        self.update()

    def mouseMoveEvent(self, e) -> None:
        if self._sel_anchor is not None and e.buttons() & Qt.MouseButton.LeftButton:
            self.sel = (self._sel_anchor, self._cell_at(e.position()))
            self.update()

    def mouseReleaseEvent(self, e) -> None:
        if self.sel and self.sel[0] == self.sel[1]:
            self.sel = None
        self._sel_anchor = None

    def selected_text(self) -> str:
        sel = self._normalized_sel()
        if not sel:
            return ""
        (sy, sx), (ey, ex) = sel
        rows = self._visible_rows()
        out = []
        for y in range(sy, ey + 1):
            line = rows[y]
            a = sx if y == sy else 0
            b = ex if y == ey else self.screen.columns
            out.append("".join(line[x].data for x in range(a, b)).rstrip())
        return "\n".join(out)

    def paste(self) -> None:
        text = QGuiApplication.clipboard().text()
        if not text:
            return
        if BRACKETED_PASTE in self.screen.mode:
            text = f"\x1b[200~{text}\x1b[201~"
        self.send(text)

    def wheelEvent(self, e) -> None:
        lines = int(-e.angleDelta().y() / 40) or (-1 if e.angleDelta().y() > 0 else 1)
        self.scroll = max(0, min(len(self.screen.history.top), self.scroll - lines))
        self.update()

    # ── keyboard ───────────────────────────────────────────────────────────
    def event(self, e) -> bool:
        # Control-key combinations belong to the shell (Ctrl+N, Ctrl+O, Ctrl+T, Ctrl+R…), not
        # to the window's shortcuts — except digits (view switching) and the terminal toggle.
        if e.type() == QEvent.Type.ShortcutOverride:
            mods = e.modifiers()
            ctrl = Qt.KeyboardModifier.MetaModifier if MAC else Qt.KeyboardModifier.ControlModifier
            if (mods & ctrl and not mods & Qt.KeyboardModifier.ShiftModifier
                    and e.key() != Qt.Key.Key_QuoteLeft and not Qt.Key.Key_0 <= e.key() <= Qt.Key.Key_9):
                e.accept()
                return True
        return super().event(e)

    def focusNextPrevChild(self, nxt: bool) -> bool:
        return False   # Tab belongs to the shell

    def keyPressEvent(self, e: QKeyEvent) -> None:
        if self.exited_code is not None:
            self.parent_panel_close()
            return
        mods = e.modifiers()
        # On macOS Qt reports Cmd as Control and the physical Control key as Meta.
        cmd = mods & Qt.KeyboardModifier.ControlModifier if MAC else Qt.KeyboardModifier.NoModifier
        ctrl = mods & (Qt.KeyboardModifier.MetaModifier if MAC else Qt.KeyboardModifier.ControlModifier)
        alt = mods & Qt.KeyboardModifier.AltModifier
        key = e.key()
        if cmd or (not MAC and ctrl and mods & Qt.KeyboardModifier.ShiftModifier):
            if key == Qt.Key.Key_C and self.sel:
                QGuiApplication.clipboard().setText(self.selected_text())
                return
            if key == Qt.Key.Key_V:
                self.paste()
                return
            if key == Qt.Key.Key_K and MAC:
                self.send("\x0c")
                return
            if MAC:
                e.ignore()
                return
        self.scroll = 0
        self.sel = None
        if key in ARROWS:
            mode = "O" if DECCKM in self.screen.mode and not (ctrl or alt) else "["
            seq = f"\x1b{mode}{ARROWS[key]}"
            if alt:
                seq = "\x1b" + seq
            self.send(seq)
            return
        if key in KEYMAP:
            seq = KEYMAP[key]
            if alt:
                seq = "\x1b" + seq
            self.send(seq)
            return
        if ctrl and Qt.Key.Key_A <= key <= Qt.Key.Key_Z:
            self.send(chr(key - Qt.Key.Key_A + 1))
            return
        if ctrl and key in (Qt.Key.Key_BracketLeft, Qt.Key.Key_Backslash, Qt.Key.Key_BracketRight, Qt.Key.Key_Space):
            self.send({Qt.Key.Key_BracketLeft: "\x1b", Qt.Key.Key_Backslash: "\x1c", Qt.Key.Key_BracketRight: "\x1d", Qt.Key.Key_Space: "\x00"}[key])
            return
        text = e.text()
        if alt and MAC and Qt.Key.Key_A <= key <= Qt.Key.Key_Z:
            # Option as Meta, like iTerm's "Esc+": word motions in shells and Claude Code.
            self.send("\x1b" + chr(key).lower())
            return
        if text:
            self.send(text)

    def inputMethodEvent(self, e) -> None:
        if e.commitString():
            self.send(e.commitString())

    def parent_panel_close(self) -> None:
        panel = self.parentWidget()
        while panel is not None and not isinstance(panel, TerminalPanel):
            panel = panel.parentWidget()
        if panel:
            panel.close_widget(self)


class TerminalPanel(QWidget):
    """Tabs of terminals. New shells open in the current project folder."""

    visibility_wanted = Signal(bool)

    def __init__(self, api, get_project, get_claude_accounts=None):
        super().__init__()
        self.api = api
        self.get_project = get_project
        self.get_claude_accounts = get_claude_accounts or (lambda: [])
        t = theme.current()
        self.tabs = QTabBar()
        self.tabs.setMovable(False)        # tab order must stay in step with the stack
        self.tabs.setExpanding(False)
        self.tabs.setDocumentMode(True)
        self._pending = 0
        self.tabs.currentChanged.connect(self._switch)
        self.stack = QStackedWidget()
        def tool(name, tip, on):
            b = QToolButton()
            b.setIcon(icon(name, t.text2, 15))
            b.setToolTip(tip)
            b.setAutoRaise(True)
            b.clicked.connect(on)
            return b
        head = QHBoxLayout()
        head.setContentsMargins(4, 0, 6, 0)
        head.addWidget(self.tabs, 1)
        head.addWidget(tool("plus", "New terminal", lambda: self.open("shell")))
        head.addWidget(tool("bot", "Claude Code (interactive)", lambda: self.open("claude")))
        head.addWidget(tool("x", "Hide terminal", lambda: self.visibility_wanted.emit(False)))
        lay = QVBoxLayout(self)
        lay.setContentsMargins(0, 0, 0, 0)
        lay.setSpacing(0)
        lay.addLayout(head)
        lay.addWidget(self.stack, 1)

    def open(self, profile: str = "shell", **opts) -> None:
        self._pending += 1
        if not self.isVisible():
            self.visibility_wanted.emit(True)
        QTimer.singleShot(0, lambda: self._create(profile, opts, 0))

    def _create(self, profile: str, opts: dict, tries: int) -> None:
        # Wait for the panel to be laid out, so the PTY starts at the size it is shown at.
        if (self.stack.width() < 100 or self.stack.height() < 60) and tries < 20:
            QTimer.singleShot(25, lambda: self._create(profile, opts, tries + 1))
            return
        self._pending -= 1
        proj = self.get_project()
        cols, rows = TerminalWidget.grid_for(self.stack.width(), self.stack.height()) if self.stack.width() >= 100 else (100, 24)
        body = {"profile": profile, "projectId": proj.get("id") if proj else None, "cols": cols, "rows": rows, **opts}
        if profile != "shell" and not opts.get("accountDir"):
            accts = self.get_claude_accounts()
            default = next((a for a in accts if a.get("isDefault")), None)
            if default:
                body["accountDir"] = default["dir"]
        self.api.post("/api/terminals", body).ok(lambda d: self._mount(d["terminal"])).err(
            lambda e: self.window().toast(f"Could not open a terminal: {e}", "crit"))

    def _mount(self, info: dict, quiet: bool = False) -> None:
        w = TerminalWidget(self.api, info)
        w.title_changed.connect(lambda title, w=w: self._retitle(w, title))
        self.stack.addWidget(w)
        i = self.tabs.addTab(icon("terminal" if info.get("profile") == "shell" else "bot", theme.current().text3, 14), info.get("title") or "terminal")
        close = QToolButton()
        close.setIcon(icon("x", theme.current().text3, 12))
        close.setFixedSize(18, 18)
        close.setToolTip("Close terminal")
        close.clicked.connect(lambda _=False, w=w: self.close_widget(w))
        self.tabs.setTabButton(i, QTabBar.ButtonPosition.RightSide, close)
        self.tabs.setCurrentIndex(i)
        self.stack.setCurrentWidget(w)
        if not quiet:
            w.setFocus()
            self.visibility_wanted.emit(True)

    def _retitle(self, w, title: str) -> None:
        i = self.stack.indexOf(w)
        if i >= 0:
            self.tabs.setTabText(i, title[:28])

    def _switch(self, i: int) -> None:
        if 0 <= i < self.stack.count():
            self.stack.setCurrentIndex(i)
            self.stack.currentWidget().setFocus()

    def close_widget(self, w) -> None:
        i = self.stack.indexOf(w)
        if i < 0:
            return
        w.close_terminal()
        self.tabs.removeTab(i)
        self.stack.removeWidget(w)
        w.deleteLater()
        if self.stack.count() == 0:
            self.visibility_wanted.emit(False)

    def restore(self, show: bool = False) -> None:
        """Reattach to terminals still running on the server; show the panel if it was open."""
        def got(d):
            for info in d.get("terminals", []):
                self._mount(info, quiet=True)
            if show:
                self.visibility_wanted.emit(True)
        self.api.get("/api/terminals").ok(got).err(lambda e: show and self.visibility_wanted.emit(True))

    def ensure_one(self) -> None:
        if self.stack.count():
            self.stack.currentWidget().setFocus()
        elif not self._pending:          # one is already on its way
            self.open("shell")
