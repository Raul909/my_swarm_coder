"""Explorer and editor: the open project's files, edited in place with line numbers and
syntax colouring, saved through the server (which keeps every path inside the project)."""

from __future__ import annotations

import re
from pathlib import PurePosixPath

from PySide6.QtCore import QRect, QRegularExpression, QSize, Qt, Signal
from PySide6.QtGui import QColor, QFont, QKeySequence, QPainter, QSyntaxHighlighter, QTextCharFormat, QTextFormat
from PySide6.QtWidgets import (QFrame, QInputDialog, QMenu, QMessageBox, QPlainTextEdit, QSplitter, QTabBar, QTabWidget,
                               QTextEdit, QToolButton, QTreeWidget, QTreeWidgetItem, QWidget)

from . import theme
from .icons import icon
from .widgets import button, hbox, label, vbox

KEYWORDS = {
    "py": "and as assert async await break class continue def del elif else except False finally for from global if import in is "
          "lambda None nonlocal not or pass raise return True try while with yield self match case",
    "js": "async await break case catch class const continue debugger default delete do else export extends false finally for "
          "function if import in instanceof let new null of return super switch this throw true try typeof undefined var void "
          "while with yield interface type enum implements private public readonly",
    "sh": "if then else elif fi for while do done case esac function in return export local echo exit",
    "go": "break case chan const continue default defer else fallthrough for func go goto if import interface map package range "
          "return select struct switch type var nil true false",
    "rs": "as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref "
          "return self Self static struct super trait true type unsafe use where while",
}
LANG = {".py": "py", ".js": "js", ".mjs": "js", ".cjs": "js", ".ts": "js", ".tsx": "js", ".jsx": "js", ".json": "json",
        ".sh": "sh", ".zsh": "sh", ".bash": "sh", ".go": "go", ".rs": "rs", ".css": "css", ".html": "html", ".md": "md",
        ".yml": "yaml", ".yaml": "yaml", ".toml": "yaml"}
COMMENT = {"py": "#", "sh": "#", "yaml": "#", "js": "//", "go": "//", "rs": "//", "css": None, "json": None, "html": None, "md": None}


class Highlighter(QSyntaxHighlighter):
    """Keywords, strings, numbers and comments — enough to read code comfortably."""

    def __init__(self, doc, lang: str):
        super().__init__(doc)
        t = theme.current()
        dark = t.name == "dark"

        def fmt(color: str, bold: bool = False, italic: bool = False) -> QTextCharFormat:
            f = QTextCharFormat()
            f.setForeground(QColor(color))
            if bold:
                f.setFontWeight(QFont.Weight.DemiBold)
            f.setFontItalic(italic)
            return f
        kw = fmt("#c792ea" if dark else "#7c3aad", bold=True)
        string = fmt("#c3e88d" if dark else "#2f7d32")
        number = fmt("#f78c6c" if dark else "#b5541c")
        comment = fmt(t.text3, italic=True)
        key = fmt("#82aaff" if dark else "#1f5fbf")
        self.rules: list[tuple[QRegularExpression, QTextCharFormat]] = []
        words = KEYWORDS.get(lang)
        if words:
            self.rules.append((QRegularExpression(r"\b(" + "|".join(map(re.escape, words.split())) + r")\b"), kw))
        if lang in ("json", "yaml"):
            self.rules.append((QRegularExpression(r'"[^"\\]*(\\.[^"\\]*)*"\s*(?=:)|^\s*[\w.-]+(?=\s*[:=])'), key))
        if lang == "md":
            self.rules.append((QRegularExpression(r"^#{1,6} .*"), kw))
            self.rules.append((QRegularExpression(r"`[^`]+`"), string))
        if lang == "css":
            self.rules.append((QRegularExpression(r"[\w-]+(?=\s*:)"), key))
        if lang == "html":
            self.rules.append((QRegularExpression(r"</?[\w-]+|/?>"), kw))
            self.rules.append((QRegularExpression(r"\b[\w-]+(?==)"), key))
        self.rules.append((QRegularExpression(r"\b\d+(\.\d+)?\b"), number))
        if lang != "md":
            self.rules.append((QRegularExpression(r'"[^"\\\n]*(\\.[^"\\\n]*)*"|\'[^\'\\\n]*(\\.[^\'\\\n]*)*\'|`[^`]*`'), string))
        c = COMMENT.get(lang)
        if c:
            self.rules.append((QRegularExpression(re.escape(c) + r"[^\n]*" if c == "#" else r"(?<![:\"'])" + re.escape(c) + r"[^\n]*"), comment))
        self.block_comment = (QRegularExpression(r"/\*"), QRegularExpression(r"\*/")) if lang in ("js", "go", "rs", "css") else None
        if lang == "html":
            self.block_comment = (QRegularExpression(r"<!--"), QRegularExpression(r"-->"))
        self.comment_fmt = comment

    def highlightBlock(self, text: str) -> None:
        for rx, f in self.rules:
            it = rx.globalMatch(text)
            while it.hasNext():
                m = it.next()
                self.setFormat(m.capturedStart(), m.capturedLength(), f)
        if not self.block_comment:
            return
        start_rx, end_rx = self.block_comment
        self.setCurrentBlockState(0)
        if self.previousBlockState() == 1:
            start = 0
        else:
            m = start_rx.match(text)
            start = m.capturedStart() if m.hasMatch() else -1
        while start >= 0:
            m = end_rx.match(text, start)
            if m.hasMatch():
                length = m.capturedEnd() - start
            else:
                self.setCurrentBlockState(1)
                length = len(text) - start
            self.setFormat(start, length, self.comment_fmt)
            nxt = start_rx.match(text, start + length)
            start = nxt.capturedStart() if nxt.hasMatch() else -1


class LineNumbers(QWidget):
    def __init__(self, editor: "CodeEditor"):
        super().__init__(editor)
        self.editor = editor

    def sizeHint(self) -> QSize:
        return QSize(self.editor.gutter_width(), 0)

    def paintEvent(self, e) -> None:
        self.editor.paint_gutter(e)


class CodeEditor(QPlainTextEdit):
    dirty_changed = Signal(bool)

    def __init__(self, path: str, text: str):
        super().__init__()
        self.setObjectName("Editor")
        self.path = path
        self.setFont(theme.mono_font(12.5))
        self.setLineWrapMode(QPlainTextEdit.LineWrapMode.NoWrap)
        self.setTabStopDistance(self.fontMetrics().horizontalAdvance(" ") * 4)
        self.setPlainText(text)
        self.document().setModified(False)
        self.document().modificationChanged.connect(self.dirty_changed.emit)
        ext = PurePosixPath(path).suffix.lower()
        self._hl = Highlighter(self.document(), LANG.get(ext, ""))
        self.gutter = LineNumbers(self)
        self.blockCountChanged.connect(lambda _: self.setViewportMargins(self.gutter_width(), 0, 0, 0))
        self.updateRequest.connect(self._update_gutter)
        self.cursorPositionChanged.connect(self._highlight_line)
        self.setViewportMargins(self.gutter_width(), 0, 0, 0)
        self._highlight_line()
        self.setStyleSheet("QPlainTextEdit { border: none; border-radius: 0; padding: 0; }")

    def gutter_width(self) -> int:
        digits = max(3, len(str(self.blockCount())))
        return 14 + self.fontMetrics().horizontalAdvance("9") * digits

    def _update_gutter(self, rect, dy) -> None:
        if dy:
            self.gutter.scroll(0, dy)
        else:
            self.gutter.update(0, rect.y(), self.gutter.width(), rect.height())

    def resizeEvent(self, e) -> None:
        super().resizeEvent(e)
        cr = self.contentsRect()
        self.gutter.setGeometry(QRect(cr.left(), cr.top(), self.gutter_width(), cr.height()))

    def paint_gutter(self, e) -> None:
        t = theme.current()
        p = QPainter(self.gutter)
        p.fillRect(e.rect(), QColor(t.surface1))
        block = self.firstVisibleBlock()
        n = block.blockNumber()
        top = round(self.blockBoundingGeometry(block).translated(self.contentOffset()).top())
        bottom = top + round(self.blockBoundingRect(block).height())
        current = self.textCursor().blockNumber()
        p.setFont(self.font())
        while block.isValid() and top <= e.rect().bottom():
            if block.isVisible() and bottom >= e.rect().top():
                p.setPen(QColor(t.text if n == current else t.text3))
                p.drawText(0, top, self.gutter.width() - 8, self.fontMetrics().height(), Qt.AlignmentFlag.AlignRight, str(n + 1))
            block = block.next()
            top = bottom
            bottom = top + round(self.blockBoundingRect(block).height())
            n += 1

    def _highlight_line(self) -> None:
        sel = QTextEdit.ExtraSelection()
        sel.format.setBackground(QColor(theme.current().surface1))
        sel.format.setProperty(QTextFormat.Property.FullWidthSelection, True)
        sel.cursor = self.textCursor()
        sel.cursor.clearSelection()
        self.setExtraSelections([sel])
        self.gutter.update()

    def keyPressEvent(self, e) -> None:
        # Keep the indentation of the line above on Enter.
        if e.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter) and not e.modifiers():
            line = self.textCursor().block().text()
            indent = line[: len(line) - len(line.lstrip())]
            opener = line.rstrip()[-1:]
            if opener in "{[(" and opener or (opener == ":" and self.path.endswith(".py")):
                indent += self.indent_unit()
            super().keyPressEvent(e)
            self.insertPlainText(indent)
            return
        if e.key() == Qt.Key.Key_Tab and not e.modifiers():
            self.insertPlainText(self.indent_unit())
            return
        super().keyPressEvent(e)

    def indent_unit(self) -> str:
        return "    " if self.path.endswith((".py", ".rs", ".go", ".java", ".kt", ".swift")) else "  "


class FilesView(QWidget):
    toast = Signal(str, str)
    open_folder = Signal()

    def __init__(self, api, app_state):
        super().__init__()
        self.api = api
        self.state = app_state
        self.title = label("EXPLORER", "SectionTitle")
        self.tree = QTreeWidget()
        self.tree.setHeaderHidden(True)
        self.tree.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.tree.setTextElideMode(Qt.TextElideMode.ElideRight)
        self.tree.setIndentation(14)
        self.tree.itemActivated.connect(self._activate)
        self.tree.itemClicked.connect(self._activate)
        self.tree.itemExpanded.connect(self._expand)
        self.tree.itemCollapsed.connect(self._collapse)
        self.tree.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.tree.customContextMenuRequested.connect(self._menu)
        self.empty = QWidget()
        self.empty.setLayout(vbox(label("No folder open.", "Muted"), button("Open folder…", "", "folder-open", on=self.open_folder.emit), "stretch", spacing=8))
        side = QWidget()
        side.setLayout(vbox(hbox(self.title, "stretch",
                                 button("", "ghost", "file", "New file", lambda: self._new(False, "")),
                                 button("", "ghost", "folder-open", "New folder", lambda: self._new(True, "")),
                                 button("", "ghost", "refresh", "Refresh", self.load_tree), spacing=2),
                            self.tree, self.empty, spacing=6, margins=(10, 10, 6, 10)))
        side.setMinimumWidth(220)
        self.tabs = QTabWidget()
        self.tabs.setMovable(True)
        self.tabs.setDocumentMode(True)
        self.placeholder = QWidget()
        save_key = QKeySequence(QKeySequence.StandardKey.Save).toString(QKeySequence.SequenceFormat.NativeText)
        hint = label(f"Pick a file in the explorer to edit it.  {save_key} saves.", "Muted")
        hint.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.placeholder.setLayout(vbox("stretch", hint, "stretch"))
        main = QWidget()
        main.setLayout(vbox(self.tabs, self.placeholder, spacing=0))
        split = QSplitter()
        split.addWidget(side)
        split.addWidget(main)
        split.setStretchFactor(1, 1)
        split.setSizes([260, 900])
        self.setLayout(vbox(split))
        self._sync_placeholder()

    # ── tree ────────────────────────────────────────────────────────────────
    def load_tree(self) -> None:
        proj = self.state.project
        self.tree.clear()
        self.tree.setVisible(bool(proj))
        self.empty.setVisible(not proj)
        self.title.setText(proj["name"].upper() if proj else "EXPLORER")
        if not proj:
            return
        expanded = set(self.state.settings.value(f"files/open/{proj['id']}", []) or [])

        def got(d):
            t = theme.current()
            def build(nodes, parent):
                for n in sorted(nodes, key=lambda x: (x.get("type") != "directory", x.get("name", "").lower())):
                    it = QTreeWidgetItem([n.get("name", "")])
                    it.setData(0, Qt.ItemDataRole.UserRole, n)
                    it.setToolTip(0, n.get("path", ""))
                    is_dir = n.get("type") == "directory"
                    it.setIcon(0, icon("files" if is_dir else "file", t.text3, 14))
                    if is_dir and n.get("children"):
                        it.setChildIndicatorPolicy(QTreeWidgetItem.ChildIndicatorPolicy.ShowIndicator)
                        it.setData(0, Qt.ItemDataRole.UserRole + 1, False)        # children not built yet
                    (parent.addChild(it) if isinstance(parent, QTreeWidgetItem) else self.tree.addTopLevelItem(it))
                    if is_dir and n.get("path") in expanded:
                        it.setExpanded(True)
            self._build = build
            build(d.get("tree") or [], self.tree)
        self.api.get(f"/api/projects/{proj['id']}/tree").ok(got).err(lambda e: self.toast.emit(f"Could not read the folder: {e}", "crit"))

    def _expand(self, it: QTreeWidgetItem) -> None:
        n = it.data(0, Qt.ItemDataRole.UserRole) or {}
        if it.data(0, Qt.ItemDataRole.UserRole + 1) is False:
            it.setData(0, Qt.ItemDataRole.UserRole + 1, True)
            self._build(n.get("children") or [], it)
        proj = self.state.project
        if proj:
            key = f"files/open/{proj['id']}"
            opened = set(self.state.settings.value(key, []) or [])
            opened.add(n.get("path"))
            self.state.settings.setValue(key, sorted(p for p in opened if p)[-200:])

    def _collapse(self, it: QTreeWidgetItem) -> None:
        proj = self.state.project
        n = it.data(0, Qt.ItemDataRole.UserRole) or {}
        if proj:
            key = f"files/open/{proj['id']}"
            opened = set(self.state.settings.value(key, []) or [])
            opened.discard(n.get("path"))
            self.state.settings.setValue(key, sorted(p for p in opened if p))

    def _activate(self, it: QTreeWidgetItem, _col: int = 0) -> None:
        n = it.data(0, Qt.ItemDataRole.UserRole) or {}
        if n.get("type") == "directory":
            return
        self.open_file(n["path"])

    def _menu(self, pos) -> None:
        it = self.tree.itemAt(pos)
        n = (it.data(0, Qt.ItemDataRole.UserRole) if it else None) or {}
        base = n.get("path", "") if n.get("type") == "directory" else str(PurePosixPath(n.get("path", "")).parent) if n else ""
        base = "" if base == "." else base
        m = QMenu(self)
        m.addAction("New file…", lambda: self._new(False, base))
        m.addAction("New folder…", lambda: self._new(True, base))
        if n:
            m.addSeparator()
            m.addAction("Rename…", lambda: self._rename(n))
            m.addAction("Delete…", lambda: self._delete(n))
        m.exec(self.tree.viewport().mapToGlobal(pos))

    def _new(self, is_dir: bool, base: str) -> None:
        proj = self.state.project
        if not proj:
            self.open_folder.emit()
            return
        name, ok = QInputDialog.getText(self, "New folder" if is_dir else "New file", "Name (relative to the project)", text=f"{base}/" if base else "")
        if not ok or not name.strip().strip("/"):
            return
        path = name.strip().strip("/")

        def done(_):
            self.load_tree()
            if not is_dir:
                self.open_file(path)
        self.api.post(f"/api/projects/{proj['id']}/file", {"path": path, "isDir": is_dir}).ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    def _rename(self, n: dict) -> None:
        proj = self.state.project
        new, ok = QInputDialog.getText(self, "Rename", "New path", text=n["path"])
        if not ok or not new.strip() or new.strip() == n["path"]:
            return

        def done(_):
            for i in range(self.tabs.count()):
                ed = self.tabs.widget(i)
                if ed.path == n["path"]:
                    ed.path = new.strip()
                    self.tabs.setTabText(i, PurePosixPath(ed.path).name)
            self.load_tree()
        self.api.patch(f"/api/projects/{proj['id']}/file", {"path": n["path"], "newPath": new.strip()}).ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    def _delete(self, n: dict) -> None:
        proj = self.state.project
        what = "folder and everything in it" if n.get("type") == "directory" else "file"
        if QMessageBox.warning(self, "Delete?", f"Delete the {what} “{n['path']}” from disk?",
                               QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.Cancel) != QMessageBox.StandardButton.Yes:
            return
        from urllib.parse import quote

        def done(_):
            for i in reversed(range(self.tabs.count())):
                ed = self.tabs.widget(i)
                if ed.path == n["path"] or ed.path.startswith(n["path"] + "/"):
                    self.tabs.removeTab(i)
            self._sync_placeholder()
            self.load_tree()
        self.api.delete(f"/api/projects/{proj['id']}/file?path={quote(n['path'])}").ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    # ── editor ──────────────────────────────────────────────────────────────
    def open_file(self, path: str) -> None:
        for i in range(self.tabs.count()):
            if self.tabs.widget(i).path == path:
                self.tabs.setCurrentIndex(i)
                return
        proj = self.state.project
        from urllib.parse import quote

        def got(d):
            ed = CodeEditor(path, d.get("content", ""))
            i = self.tabs.addTab(ed, icon("file", theme.current().text3, 14), PurePosixPath(path).name)
            self.tabs.setTabToolTip(i, path)
            close = QToolButton()
            close.setIcon(icon("x", theme.current().text3, 12))
            close.setFixedSize(18, 18)
            close.setToolTip("Close")
            close.clicked.connect(lambda _=False, ed=ed: self.close_tab(self.tabs.indexOf(ed)))
            self.tabs.tabBar().setTabButton(i, QTabBar.ButtonPosition.RightSide, close)
            ed.dirty_changed.connect(lambda dirty, ed=ed: self._mark(ed, dirty))
            self.tabs.setCurrentIndex(i)
            ed.setFocus()
            self._sync_placeholder()
        self.api.get(f"/api/projects/{proj['id']}/file?path={quote(path)}").ok(got).err(lambda e: self.toast.emit(f"Could not open {path}: {e}", "crit"))

    def _mark(self, ed: CodeEditor, dirty: bool) -> None:
        i = self.tabs.indexOf(ed)
        if i >= 0:
            self.tabs.setTabText(i, f"{'● ' if dirty else ''}{PurePosixPath(ed.path).name}")

    def save_current(self) -> None:
        ed = self.tabs.currentWidget()
        if isinstance(ed, CodeEditor):
            self.save(ed)

    def save(self, ed: CodeEditor, then=None) -> None:
        proj = self.state.project
        if not proj:
            return

        def done(_):
            ed.document().setModified(False)
            self.toast.emit(f"Saved {PurePosixPath(ed.path).name}", "good")
            if then:
                then()
        self.api.put(f"/api/projects/{proj['id']}/file", {"path": ed.path, "content": ed.toPlainText()}).ok(done).err(lambda e: self.toast.emit(f"Save failed: {e}", "crit"))

    def close_tab(self, i: int) -> None:
        ed = self.tabs.widget(i)
        if ed.document().isModified():
            r = QMessageBox.question(self, "Save changes?", f"{PurePosixPath(ed.path).name} has unsaved changes.",
                                     QMessageBox.StandardButton.Save | QMessageBox.StandardButton.Discard | QMessageBox.StandardButton.Cancel)
            if r == QMessageBox.StandardButton.Cancel:
                return
            if r == QMessageBox.StandardButton.Save:
                self.save(ed, lambda: self.close_tab(self.tabs.indexOf(ed)))
                return
        self.tabs.removeTab(i)
        ed.deleteLater()
        self._sync_placeholder()

    def dirty_count(self) -> int:
        return sum(1 for i in range(self.tabs.count()) if self.tabs.widget(i).document().isModified())

    def drop_all(self) -> None:
        while self.tabs.count():
            w = self.tabs.widget(0)
            self.tabs.removeTab(0)
            w.deleteLater()
        self._sync_placeholder()

    def _sync_placeholder(self) -> None:
        has = self.tabs.count() > 0
        self.tabs.setVisible(has)
        self.placeholder.setVisible(not has)
