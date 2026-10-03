"""Design tokens shared with the web UI, as a Qt palette and stylesheet.

Same values as public/style.css so the desktop app and the browser read as one
product. Follows the system light/dark setting and switches live when it changes.
"""

from __future__ import annotations

import sys
from dataclasses import dataclass

from PySide6.QtCore import Qt
from PySide6.QtGui import QColor, QFont, QFontDatabase, QGuiApplication, QPalette


@dataclass(frozen=True)
class Tokens:
    name: str
    bg: str
    surface1: str
    surface2: str
    surface3: str
    surface4: str
    border: str
    border2: str
    text: str
    text2: str
    text3: str
    accent: str
    accent_ink: str
    accent_wash: str
    good: str
    warning: str
    critical: str
    series1: str
    series2: str
    series3: str
    grid: str
    axis: str
    selection: str


DARK = Tokens(
    name="dark", bg="#111110", surface1="#1a1a19", surface2="#222220", surface3="#2c2c2a", surface4="#383835",
    border="rgba(255,255,255,20)", border2="rgba(255,255,255,36)",
    text="#f3f2ee", text2="#c3c2b7", text3="#8f8d86",
    accent="#8ccf2e", accent_ink="#0b0d06", accent_wash="rgba(140,207,46,31)",
    good="#0ca30c", warning="#fab219", critical="#e05252",
    series1="#3987e5", series2="#d95926", series3="#199e70", grid="#2c2c2a", axis="#383835",
    selection="#2a4a73",
)

LIGHT = Tokens(
    name="light", bg="#f6f6f3", surface1="#fcfcfb", surface2="#f0efeb", surface3="#e6e5df", surface4="#d6d5ce",
    border="rgba(11,11,11,23)", border2="rgba(11,11,11,41)",
    text="#0b0b0b", text2="#52514e", text3="#6f6e69",
    accent="#3f7d00", accent_ink="#ffffff", accent_wash="rgba(63,125,0,26)",
    good="#0ca30c", warning="#b07800", critical="#d03b3b",
    series1="#2a78d6", series2="#eb6834", series3="#1baf7a", grid="#e1e0d9", axis="#c3c2b7",
    selection="#cfe0f6",
)

_current: Tokens = DARK


def current() -> Tokens:
    return _current


def system_is_dark() -> bool:
    hints = QGuiApplication.styleHints()
    try:
        return hints.colorScheme() == Qt.ColorScheme.Dark
    except AttributeError:  # Qt < 6.5
        return QGuiApplication.palette().color(QPalette.ColorRole.Window).lightness() < 128


_families: dict[tuple[str, ...], list[str]] = {}


def _installed(*names: str) -> list[str]:
    """Only families that exist: asking Qt for a missing one makes it build its whole
    alias table first (~100 ms at startup)."""
    if names not in _families:
        have = set(QFontDatabase.families())
        # The macOS system UI font is hidden from the family list but always present.
        _families[names] = [n for n in names if n in have or (n.startswith(".") and sys.platform == "darwin")]
    return _families[names]


def ui_font(size: float = 13, weight: int = 400) -> QFont:
    f = QFont()
    fams = _installed(".AppleSystemUIFont", "SF Pro Text", "Segoe UI", "Helvetica Neue", "Arial")
    if fams:
        f.setFamilies(fams)
    f.setPointSizeF(size)
    f.setWeight(QFont.Weight(weight))
    return f


def mono_font(size: float = 12.5) -> QFont:
    f = QFontDatabase.systemFont(QFontDatabase.SystemFont.FixedFont)
    f.setFamilies(_installed("SF Mono", "Menlo", "JetBrains Mono", "Cascadia Mono", "Consolas") + [f.family()])
    f.setPointSizeF(size)
    f.setStyleHint(QFont.StyleHint.Monospace)
    return f


def apply(app, tokens: Tokens | None = None) -> Tokens:
    """Apply palette + stylesheet. Returns the tokens in force."""
    global _current
    t = tokens or (DARK if system_is_dark() else LIGHT)
    _current = t
    # Fusion draws every control from our palette, so a forced light or dark theme looks the
    # same on macOS and Windows instead of mixing in the OS's own appearance.
    if app.style().name().lower() != "fusion":
        app.setStyle("Fusion")
    pal = QPalette()
    c = QColor
    pal.setColor(QPalette.ColorRole.Window, c(t.bg))
    pal.setColor(QPalette.ColorRole.WindowText, c(t.text))
    pal.setColor(QPalette.ColorRole.Base, c(t.bg))
    pal.setColor(QPalette.ColorRole.AlternateBase, c(t.surface1))
    pal.setColor(QPalette.ColorRole.Text, c(t.text))
    pal.setColor(QPalette.ColorRole.Button, c(t.surface2))
    pal.setColor(QPalette.ColorRole.ButtonText, c(t.text))
    pal.setColor(QPalette.ColorRole.Highlight, c(t.selection))
    pal.setColor(QPalette.ColorRole.HighlightedText, c(t.text))
    pal.setColor(QPalette.ColorRole.ToolTipBase, c(t.surface2))
    pal.setColor(QPalette.ColorRole.ToolTipText, c(t.text))
    pal.setColor(QPalette.ColorRole.PlaceholderText, c(t.text3))
    pal.setColor(QPalette.ColorRole.Link, c(t.series1))
    for role in (QPalette.ColorRole.Text, QPalette.ColorRole.ButtonText, QPalette.ColorRole.WindowText):
        pal.setColor(QPalette.ColorGroup.Disabled, role, c(t.text3))
    app.setPalette(pal)
    app.setFont(ui_font(13))
    app.setStyleSheet(stylesheet(t))
    return t


def stylesheet(t: Tokens) -> str:
    return f"""
    QMainWindow, QWidget#Root {{ background: {t.bg}; }}
    QWidget {{ color: {t.text}; }}
    QToolTip {{ background: {t.surface2}; color: {t.text}; border: 1px solid {t.border2}; padding: 6px 8px; border-radius: 6px; }}
    QScrollArea, QScrollArea > QWidget > QWidget {{ background: transparent; border: none; }}
    QScrollBar:vertical {{ background: transparent; width: 10px; margin: 2px; }}
    QScrollBar::handle:vertical {{ background: {t.surface4}; border-radius: 4px; min-height: 30px; }}
    QScrollBar:horizontal {{ background: transparent; height: 10px; margin: 2px; }}
    QScrollBar::handle:horizontal {{ background: {t.surface4}; border-radius: 4px; min-width: 30px; }}
    QScrollBar::add-line, QScrollBar::sub-line {{ width: 0; height: 0; }}
    QScrollBar::add-page, QScrollBar::sub-page {{ background: transparent; }}

    QFrame#ActivityBar, QFrame#SidePanel, QFrame#StatusBar, QFrame#TitleStrip {{ background: {t.surface1}; }}
    QFrame#ActivityBar {{ border-right: 1px solid {t.border}; }}
    QFrame#SidePanel {{ border-right: 1px solid {t.border}; }}
    QFrame#StatusBar {{ border-top: 1px solid {t.border}; }}
    QFrame#TitleStrip {{ border-bottom: 1px solid {t.border}; }}
    QToolButton#Act {{ border: none; border-radius: 7px; padding: 8px; color: {t.text3}; background: transparent; }}
    QToolButton#Act:hover {{ background: {t.surface2}; }}
    QToolButton#Act:checked {{ background: {t.surface3}; }}

    QFrame#Card {{ background: {t.surface1}; border: 1px solid {t.border}; border-radius: 10px; }}
    QLabel#H1 {{ font-size: 20px; font-weight: 650; }}
    QLabel#H2 {{ font-size: 16px; font-weight: 650; }}
    QLabel#H3 {{ font-size: 13px; font-weight: 600; }}
    QLabel#Muted, QLabel#Hint {{ color: {t.text3}; }}
    QLabel#Hint {{ font-size: 12px; }}
    QLabel#StatValue {{ font-size: 22px; font-weight: 650; }}
    QLabel#HeroValue {{ font-size: 38px; font-weight: 650; }}
    QLabel#SectionTitle {{ color: {t.text3}; font-size: 11px; font-weight: 650; letter-spacing: 1px; }}

    QPushButton {{ background: {t.surface2}; border: 1px solid {t.border2}; border-radius: 7px; padding: 5px 12px; color: {t.text}; }}
    QPushButton:hover {{ background: {t.surface3}; }}
    QPushButton:disabled {{ color: {t.text3}; }}
    QPushButton#Primary {{ background: {t.accent}; color: {t.accent_ink}; border: none; font-weight: 600; }}
    QPushButton#Primary:hover {{ background: {t.accent}; }}
    QPushButton#Danger {{ color: {t.critical}; }}
    QPushButton#Ghost {{ background: transparent; border: none; color: {t.text2}; }}
    QPushButton#Ghost:hover {{ background: {t.surface2}; color: {t.text}; }}
    QPushButton#Seg {{ background: transparent; border: none; border-radius: 6px; padding: 4px 10px; color: {t.text2}; }}
    QPushButton#Seg:checked {{ background: {t.surface4}; color: {t.text}; }}
    QFrame#SegBox {{ background: {t.surface2}; border: 1px solid {t.border}; border-radius: 8px; }}
    QPushButton#Send {{ background: {t.accent}; color: {t.accent_ink}; border: none; border-radius: 8px; min-width: 32px; min-height: 32px; padding: 0; font-weight: 700; }}
    QPushButton#Send:disabled {{ background: {t.surface3}; color: {t.text3}; }}
    QPushButton#Send[stop="true"] {{ background: {t.surface4}; color: {t.text}; }}

    QLineEdit, QPlainTextEdit, QTextEdit, QComboBox, QSpinBox {{
        background: {t.bg}; border: 1px solid {t.border2}; border-radius: 7px; padding: 5px 8px; color: {t.text};
        selection-background-color: {t.selection};
    }}
    QLineEdit:focus, QPlainTextEdit:focus, QTextEdit:focus, QComboBox:focus {{ border-color: {t.accent}; }}
    QComboBox::drop-down {{ border: none; width: 18px; }}
    QComboBox QAbstractItemView {{ background: {t.surface2}; border: 1px solid {t.border2}; selection-background-color: {t.surface4}; outline: 0; }}
    QFrame#Composer {{ background: {t.surface1}; border: 1px solid {t.border2}; border-radius: 12px; }}
    QFrame#Composer QPlainTextEdit {{ background: transparent; border: none; font-size: 14px; }}

    QListWidget, QTreeWidget, QTreeView {{ background: transparent; border: none; outline: 0; }}
    QListWidget::item, QTreeWidget::item, QTreeView::item {{ padding: 5px 6px; border-radius: 5px; color: {t.text2}; }}
    QListWidget::item:hover, QTreeWidget::item:hover, QTreeView::item:hover {{ background: {t.surface2}; color: {t.text}; }}
    QListWidget::item:selected, QTreeWidget::item:selected, QTreeView::item:selected {{ background: {t.surface3}; color: {t.text}; }}

    QTabWidget::pane {{ border: none; }}
    QTabBar::tab {{ background: transparent; color: {t.text3}; padding: 7px 12px; border: none; border-bottom: 2px solid transparent; }}
    QTabBar::tab:selected {{ color: {t.text}; border-bottom: 2px solid {t.accent}; }}
    QTabBar::tab:hover {{ color: {t.text2}; }}

    QTableWidget {{ background: transparent; border: none; gridline-color: {t.border}; }}
    QHeaderView::section {{ background: transparent; color: {t.text3}; border: none; border-bottom: 1px solid {t.border2}; padding: 5px 6px; font-weight: 500; }}
    QTableWidget::item {{ padding: 4px 6px; border-bottom: 1px solid {t.border}; }}

    QSplitter::handle {{ background: {t.border}; }}
    QSplitter::handle:hover {{ background: {t.accent}; }}
    QMenu {{ background: {t.surface2}; border: 1px solid {t.border2}; padding: 4px; border-radius: 8px; }}
    QMenu::item {{ padding: 6px 14px; border-radius: 5px; }}
    QMenu::item:selected {{ background: {t.surface4}; }}
    QMenu::separator {{ height: 1px; background: {t.border2}; margin: 4px 6px; }}
    QCheckBox {{ spacing: 7px; }}
    QProgressBar {{ background: {t.surface3}; border: none; border-radius: 3px; max-height: 6px; text-align: center; }}
    QProgressBar::chunk {{ background: {t.accent}; border-radius: 3px; }}
    QProgressBar[level="warn"]::chunk {{ background: {t.warning}; }}
    QProgressBar[level="crit"]::chunk {{ background: {t.critical}; }}
    QLabel#Badge {{ background: {t.surface3}; color: {t.text2}; border-radius: 9px; padding: 2px 8px; font-size: 11px; }}
    QLabel#BadgeGood {{ background: rgba(12,163,12,36); color: {t.good}; border-radius: 9px; padding: 2px 8px; font-size: 11px; }}
    QLabel#BadgeWarn {{ background: rgba(250,178,25,36); color: {t.warning}; border-radius: 9px; padding: 2px 8px; font-size: 11px; }}
    QLabel#BadgeCrit {{ background: rgba(224,82,82,36); color: {t.critical}; border-radius: 9px; padding: 2px 8px; font-size: 11px; }}
    QLabel#BadgeAccent {{ background: {t.accent_wash}; color: {t.accent}; border-radius: 9px; padding: 2px 8px; font-size: 11px; }}
    QFrame#UserBubble {{ background: {t.surface2}; border: 1px solid {t.border}; border-radius: 12px; }}
    QFrame#Notice {{ background: {t.surface1}; border: 1px solid {t.border}; border-radius: 8px; }}
    QFrame#NoticeWarn {{ background: rgba(250,178,25,28); border-radius: 8px; }}
    QFrame#NoticeCrit {{ background: rgba(224,82,82,30); border-radius: 8px; }}
    QFrame#ToolCard {{ background: {t.surface1}; border: 1px solid {t.border}; border-radius: 8px; }}
    QFrame#Toast {{ background: {t.surface2}; border: 1px solid {t.border2}; border-radius: 10px; }}
    QLabel#NoticeCrit {{ padding: 8px 10px; }}
    QLabel#Avatar {{ background: {t.accent_wash}; color: {t.accent}; border-radius: 17px; font-weight: 700; font-size: 15px; }}
    QToolButton {{ border: none; border-radius: 6px; padding: 3px 6px; background: transparent; }}
    QToolButton:hover {{ background: {t.surface2}; }}
    QToolButton::menu-indicator {{ image: none; width: 0; }}
    QLabel#StatusText {{ color: {t.text3}; font-size: 12px; }}
    QPushButton#StatusChip {{ background: transparent; border: none; border-radius: 5px; padding: 2px 8px; color: {t.text3}; font-size: 12px; }}
    QPushButton#StatusChip:hover {{ background: {t.surface3}; color: {t.text}; }}
    QFrame#Editor {{ border: none; }}
    """
