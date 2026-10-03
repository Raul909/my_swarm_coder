"""Shared widgets and formatting for the desktop app."""

from __future__ import annotations

import time
from typing import Callable, Iterable

from PySide6.QtCore import QEvent, QPoint, QSize, Qt, QTimer, QUrl
from PySide6.QtGui import QDesktopServices, QFontMetrics, QTextDocument
from PySide6.QtWidgets import (QApplication, QButtonGroup, QFrame, QHBoxLayout, QLabel, QLayout,
                               QPushButton, QSizePolicy, QTextBrowser, QVBoxLayout, QWidget)

from . import theme
from .icons import icon


# ── Formatting ────────────────────────────────────────────────────────────────
def fmt_int(n) -> str:
    try:
        return f"{round(float(n)):,}"
    except (TypeError, ValueError):
        return "—"


def fmt_num(n) -> str:
    try:
        n = float(n)
    except (TypeError, ValueError):
        return "—"
    a = abs(n)
    if a >= 1e9:
        return f"{n / 1e9:.{0 if a >= 1e10 else 1}f}B"
    if a >= 1e6:
        return f"{n / 1e6:.{0 if a >= 1e7 else 1}f}M"
    if a >= 1e3:
        return f"{n / 1e3:.{0 if a >= 1e4 else 1}f}K"
    return str(round(n))


def fmt_ms(ms) -> str:
    try:
        ms = float(ms)
    except (TypeError, ValueError):
        return "—"
    if ms <= 0:
        return "—"
    if ms < 1000:
        return f"{round(ms)} ms"
    if ms < 60000:
        return f"{ms / 1000:.{2 if ms < 10000 else 1}f} s"
    return f"{int(ms // 60000)}m {round((ms % 60000) / 1000)}s"


def fmt_usd(v) -> str:
    try:
        v = float(v)
    except (TypeError, ValueError):
        return "$0"
    if v == 0:
        return "$0"
    return f"${v:.4f}" if v < 0.01 else f"${v:.{3 if v < 10 else 2}f}"


def fmt_pct(f, digits: int = 0) -> str:
    try:
        return f"{float(f) * 100:.{digits}f}%"
    except (TypeError, ValueError):
        return "—"


def fmt_ago(t_ms) -> str:
    if not t_ms:
        return ""
    s = round(time.time() - float(t_ms) / 1000)
    if s < 45:
        return "just now"
    if s < 3600:
        return f"{round(s / 60)}m ago"
    if s < 86400:
        return f"{round(s / 3600)}h ago"
    return time.strftime("%b %d", time.localtime(float(t_ms) / 1000))


# ── Layout helpers ────────────────────────────────────────────────────────────
def clear(layout: QLayout) -> None:
    while layout.count():
        item = layout.takeAt(0)
        w = item.widget()
        if w is not None:
            w.deleteLater()
        elif item.layout() is not None:
            clear(item.layout())


def vbox(*widgets, spacing: int = 8, margins=(0, 0, 0, 0)) -> QVBoxLayout:
    lay = QVBoxLayout()
    lay.setSpacing(spacing)
    lay.setContentsMargins(*margins)
    for w in widgets:
        if isinstance(w, QLayout):
            lay.addLayout(w)
        elif w == "stretch":
            lay.addStretch(1)
        elif w is not None:
            lay.addWidget(w)
    return lay


def hbox(*widgets, spacing: int = 8, margins=(0, 0, 0, 0)) -> QHBoxLayout:
    lay = QHBoxLayout()
    lay.setSpacing(spacing)
    lay.setContentsMargins(*margins)
    for w in widgets:
        if isinstance(w, QLayout):
            lay.addLayout(w)
        elif w == "stretch":
            lay.addStretch(1)
        elif w is not None:
            lay.addWidget(w)
    return lay


def label(text: str = "", role: str | None = None, wrap: bool = False, selectable: bool = False) -> QLabel:
    lb = QLabel(text)
    if role:
        lb.setObjectName(role)
    lb.setWordWrap(wrap)
    lb.setTextFormat(Qt.TextFormat.PlainText)
    if selectable:
        lb.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
    return lb


def badge(text: str, kind: str = "") -> QLabel:
    lb = QLabel(text)
    lb.setObjectName({"good": "BadgeGood", "warn": "BadgeWarn", "crit": "BadgeCrit", "accent": "BadgeAccent"}.get(kind, "Badge"))
    lb.setTextFormat(Qt.TextFormat.PlainText)
    lb.setSizePolicy(QSizePolicy.Policy.Maximum, QSizePolicy.Policy.Fixed)   # a pill, never a block
    return lb


def button(text: str = "", kind: str = "", icon_name: str | None = None, tip: str | None = None,
           on: Callable | None = None) -> QPushButton:
    b = QPushButton(text)
    if kind:
        b.setObjectName({"primary": "Primary", "danger": "Danger", "ghost": "Ghost"}.get(kind, kind))
    if icon_name:
        t = theme.current()
        color = t.accent_ink if kind == "primary" else (t.critical if kind == "danger" else t.text2)
        b.setIcon(icon(icon_name, color, 15))
        b.setIconSize(QSize(15, 15))
    if tip:
        b.setToolTip(tip)
    if on:
        b.clicked.connect(lambda _=False: on())
    b.setCursor(Qt.CursorShape.PointingHandCursor)
    return b


class ElidedLabel(QLabel):
    """One line that shortens with an ellipsis instead of widening its parent; the full
    text is in the tooltip whenever it is cut."""

    def __init__(self, text: str = "", role: str | None = None, mode=Qt.TextElideMode.ElideRight):
        super().__init__()
        if role:
            self.setObjectName(role)
        self._full = ""
        self._mode = mode
        self.setTextFormat(Qt.TextFormat.PlainText)
        self.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)
        self.setText(text)

    def setText(self, text: str) -> None:  # noqa: N802 — Qt naming
        self._full = (text or "").replace("\n", " ")
        self._apply()

    def full_text(self) -> str:
        return self._full

    def resizeEvent(self, e) -> None:
        super().resizeEvent(e)
        self._apply()

    def _apply(self) -> None:
        shown = self.fontMetrics().elidedText(self._full, self._mode, max(0, self.width() - 2))
        super().setText(shown)
        self.setToolTip(self._full if shown != self._full else "")

    def sizeHint(self) -> QSize:
        return QSize(self.fontMetrics().horizontalAdvance(self._full) + 4, super().sizeHint().height())

    def minimumSizeHint(self) -> QSize:
        return QSize(24, super().minimumSizeHint().height())


def plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


class Card(QFrame):
    def __init__(self, parent=None, padding: int = 14, spacing: int = 8):
        super().__init__(parent)
        self.setObjectName("Card")
        self.lay = QVBoxLayout(self)
        self.lay.setContentsMargins(padding, padding, padding, padding)
        self.lay.setSpacing(spacing)

    def add(self, w) -> "Card":
        if isinstance(w, QLayout):
            self.lay.addLayout(w)
        else:
            self.lay.addWidget(w)
        return self


class Segmented(QFrame):
    """A row of mutually exclusive buttons."""

    def __init__(self, options: Iterable[tuple[str, str]], value: str, on_change: Callable[[str], None]):
        super().__init__()
        self.setObjectName("SegBox")
        lay = QHBoxLayout(self)
        lay.setContentsMargins(2, 2, 2, 2)
        lay.setSpacing(2)
        self.group = QButtonGroup(self)
        self.group.setExclusive(True)
        self.buttons: dict[str, QPushButton] = {}
        for key, text in options:
            b = QPushButton(text)
            b.setObjectName("Seg")
            b.setCheckable(True)
            b.setChecked(key == value)
            b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.clicked.connect(lambda _=False, k=key: on_change(k))
            self.group.addButton(b)
            self.buttons[key] = b
            lay.addWidget(b)

    def set(self, key: str) -> None:
        if key in self.buttons:
            self.buttons[key].setChecked(True)


class MarkdownView(QTextBrowser):
    """Rendered markdown that sizes itself to its content (no inner scrollbars).

    QTextBrowser renders a safe subset of HTML — no scripts, no remote loads — so model
    output cannot run code here.
    """

    def __init__(self, text: str = "", parent=None):
        super().__init__(parent)
        self.setOpenLinks(False)
        self.anchorClicked.connect(lambda url: QDesktopServices.openUrl(url))
        self.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        self.setFrameShape(QFrame.Shape.NoFrame)
        self.setStyleSheet("QTextBrowser { background: transparent; border: none; padding: 0; }")
        self.document().setDocumentMargin(0)
        self._apply_css()
        self.document().contentsChanged.connect(self._fit)
        if text:
            self.set_markdown(text)

    def _apply_css(self) -> None:
        t = theme.current()
        self.document().setDefaultStyleSheet(
            f"pre, code {{ font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; background: {t.surface1}; }}"
            f"pre {{ padding: 8px; }} a {{ color: {t.series1}; }} th {{ background: {t.surface1}; }}"
            f"table {{ border-collapse: collapse; }} td, th {{ padding: 4px 8px; border: 1px solid {t.border2}; }}"
        )
        self.document().setDefaultFont(theme.ui_font(13.5))

    def set_markdown(self, text: str) -> None:
        self.setMarkdown(text or "")
        self._fit()

    def resizeEvent(self, e) -> None:
        super().resizeEvent(e)
        self._fit()

    def _fit(self) -> None:
        self.document().setTextWidth(max(10, self.viewport().width()))
        h = int(self.document().size().height()) + 4
        if self.height() != h:
            self.setFixedHeight(h)


class ToastHost(QWidget):
    """Small transient notifications in the window's bottom-right corner."""

    def __init__(self, window: QWidget):
        super().__init__(window)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.lay = QVBoxLayout(self)
        self.lay.setContentsMargins(0, 0, 0, 0)
        self.lay.setSpacing(8)
        self.lay.addStretch(1)
        window.installEventFilter(self)
        self._place()

    def eventFilter(self, obj, event) -> bool:
        if event.type() == QEvent.Type.Resize:
            self._place()
        return False

    def _place(self) -> None:
        p = self.parentWidget()
        w = min(380, p.width() - 28)
        self.setGeometry(p.width() - w - 14, 0, w, p.height() - 34)
        self.raise_()

    def show_toast(self, text: str, kind: str = "info", ms: int = 3800) -> None:
        t = theme.current()
        color = {"good": t.good, "crit": t.critical, "warn": t.warning}.get(kind, t.series1)
        frame = QFrame()
        frame.setObjectName("Toast")
        lay = QHBoxLayout(frame)
        lay.setContentsMargins(12, 9, 12, 9)
        ic = QLabel()
        ic.setPixmap(icon("check" if kind == "good" else "alert" if kind in ("crit", "warn") else "info", color, 16).pixmap(16, 16))
        lay.addWidget(ic, 0, Qt.AlignmentFlag.AlignTop)
        lb = label(text, wrap=True)
        lay.addWidget(lb, 1)
        self.lay.addWidget(frame)
        self._place()
        QTimer.singleShot(ms, frame.deleteLater)


def side_list(widget) -> None:
    """Side-panel list: long titles elide instead of scrolling the panel sideways."""
    widget.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
    widget.setTextElideMode(Qt.TextElideMode.ElideRight)
    widget.setUniformItemSizes(False)
    widget.setWordWrap(False)


def elide(text: str, font, width: int) -> str:
    return QFontMetrics(font).elidedText(text, Qt.TextElideMode.ElideRight, width)
