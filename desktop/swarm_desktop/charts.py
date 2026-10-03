"""Charts painted with QPainter, to the same spec as the web dashboard: bars capped at
24px with 4px rounded data ends, a 2px surface gap between stacked segments, hairline
gridlines, hover tooltips, and colors from validated tokens — never from rank."""

from __future__ import annotations

import math

from PySide6.QtCore import QPointF, QRectF, Qt
from PySide6.QtGui import QColor, QPainter, QPainterPath, QPen
from PySide6.QtWidgets import QSizePolicy, QToolTip, QWidget

from . import theme
from .widgets import fmt_int, fmt_num


def nice_max(v: float, ticks: int = 4) -> tuple[float, float]:
    if v <= 0:
        return 1.0, 0.25
    raw = v / ticks
    pw = 10 ** math.floor(math.log10(raw))
    step = next((m * pw for m in (1, 2, 2.5, 5, 10) if m * pw >= raw), 10 * pw)
    return step * ticks, step


def rounded_top(x: float, y: float, w: float, h: float, r: float = 4) -> QPainterPath:
    path = QPainterPath()
    if h <= 0:
        return path
    r = min(r, h, w / 2)
    path.moveTo(x, y + h)
    path.lineTo(x, y + r)
    path.quadTo(x, y, x + r, y)
    path.lineTo(x + w - r, y)
    path.quadTo(x + w, y, x + w, y + r)
    path.lineTo(x + w, y + h)
    path.closeSubpath()
    return path


class StackedColumns(QWidget):
    """series: [(key, label, color_attr)], data: [{'label': str, 'values': {key: n}}]"""

    def __init__(self, series, height: int = 200):
        super().__init__()
        self.series = series
        self.data: list[dict] = []
        self.setMinimumHeight(height)
        self.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        self.setFixedHeight(height)
        self.setMouseTracking(True)
        self._bands: list[QRectF] = []
        self._hover = -1

    def set_data(self, data: list[dict]) -> None:
        self.data = data
        self.update()

    def paintEvent(self, e) -> None:
        t = theme.current()
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        W, H = self.width(), self.height()
        pad_l, pad_r, pad_t, pad_b = 46, 8, 8, 22
        plot_w, plot_h = W - pad_l - pad_r, H - pad_t - pad_b
        totals = [sum(d["values"].get(k, 0) for k, _, _ in self.series) for d in self.data]
        p.setFont(theme.ui_font(10.5))
        if not self.data or not any(totals):
            p.setPen(QColor(t.text3))
            p.drawText(QRectF(0, 0, W, H), Qt.AlignmentFlag.AlignCenter, "No usage in this range yet.")
            return
        top, step = nice_max(max(totals))
        y = lambda v: pad_t + plot_h - (v / top) * plot_h  # noqa: E731
        v = 0.0
        while v <= top + 1e-9:
            yy = round(y(v)) + 0.5
            p.setPen(QPen(QColor(t.axis if v == 0 else t.grid), 1))
            p.drawLine(QPointF(pad_l, yy), QPointF(W - pad_r, yy))
            p.setPen(QColor(t.text3))
            p.drawText(QRectF(0, yy - 8, pad_l - 6, 16), Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter, fmt_num(v))
            v += step
        band = plot_w / len(self.data)
        bar = max(2.0, min(24.0, band * 0.62))
        every = max(1, math.ceil(len(self.data) / max(2, plot_w // 70)))
        self._bands = []
        for i, d in enumerate(self.data):
            cx = pad_l + band * i + band / 2
            x = cx - bar / 2
            acc = 0.0
            present = [k for k, _, _ in self.series if d["values"].get(k, 0) > 0]
            top_key = present[-1] if present else None
            for key, _, color_attr in self.series:
                val = d["values"].get(key, 0)
                if val <= 0:
                    continue
                y0, y1 = y(acc), y(acc + val)
                gap = 2 if acc > 0 else 0
                h = max(0.0, y0 - y1 - gap)
                color = QColor(getattr(t, color_attr))
                if i == self._hover:
                    color = color.lighter(118)
                if h > 0:
                    path = rounded_top(x, y1, bar, h) if key == top_key else QPainterPath()
                    if key != top_key:
                        path.addRect(QRectF(x, y1, bar, h))
                    p.fillPath(path, color)
                acc += val
            self._bands.append(QRectF(pad_l + band * i, pad_t, band, plot_h))
            if i % every == 0:
                p.setPen(QColor(t.text3))
                p.drawText(QRectF(cx - 40, H - 18, 80, 16), Qt.AlignmentFlag.AlignCenter, d.get("short") or d["label"])

    def mouseMoveEvent(self, e) -> None:
        idx = next((i for i, r in enumerate(self._bands) if r.contains(e.position())), -1)
        if idx != self._hover:
            self._hover = idx
            self.update()
        if idx < 0:
            QToolTip.hideText()
            return
        d = self.data[idx]
        lines = [f"<b>{d['label']}</b>"]
        for key, lab, _ in reversed(self.series):
            lines.append(f"{fmt_int(d['values'].get(key, 0))} &nbsp;<span style='color:gray'>{lab}</span>")
        lines.append(f"{fmt_int(sum(d['values'].get(k, 0) for k, _, _ in self.series))} &nbsp;<span style='color:gray'>total</span>")
        QToolTip.showText(e.globalPosition().toPoint(), "<br>".join(lines), self)

    def leaveEvent(self, e) -> None:
        self._hover = -1
        self.update()


class HBars(QWidget):
    """Horizontal bars, one hue — identity comes from the row label."""

    ROW = 26

    def __init__(self):
        super().__init__()
        self.rows: list[tuple[str, float, str]] = []   # (label, value, tooltip)
        self.setMouseTracking(True)
        self.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)

    def set_rows(self, rows) -> None:
        self.rows = rows
        self.setFixedHeight(max(30, len(rows) * self.ROW + 6))
        self.update()

    def paintEvent(self, e) -> None:
        t = theme.current()
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        p.setFont(theme.ui_font(12))
        if not self.rows:
            p.setPen(QColor(t.text3))
            p.drawText(self.rect(), Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter, "Nothing in this range.")
            return
        mx = max((v for _, v, _ in self.rows), default=1) or 1
        name_w, val_w = 130, 70
        track_w = max(40, self.width() - name_w - val_w - 20)
        for i, (lab, val, _) in enumerate(self.rows):
            yc = i * self.ROW + self.ROW / 2
            p.setPen(QColor(t.text2))
            p.drawText(QRectF(0, yc - 9, name_w, 18), Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter, lab)
            w = max(2.0, (val / mx) * track_w)
            path = QPainterPath()
            r = QRectF(name_w + 10, yc - 5, w, 10)
            path.moveTo(r.left(), r.top())
            path.lineTo(r.right() - 4, r.top())
            path.quadTo(r.right(), r.top(), r.right(), r.top() + 4)
            path.lineTo(r.right(), r.bottom() - 4)
            path.quadTo(r.right(), r.bottom(), r.right() - 4, r.bottom())
            path.lineTo(r.left(), r.bottom())
            path.closeSubpath()
            p.fillPath(path, QColor(t.series1))
            p.setPen(QColor(t.text))
            p.drawText(QRectF(self.width() - val_w, yc - 9, val_w, 18), Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter, fmt_num(val))

    def mouseMoveEvent(self, e) -> None:
        i = int(e.position().y() // self.ROW)
        if 0 <= i < len(self.rows) and self.rows[i][2]:
            QToolTip.showText(e.globalPosition().toPoint(), self.rows[i][2], self)
        else:
            QToolTip.hideText()


class Histogram(QWidget):
    def __init__(self, height: int = 150):
        super().__init__()
        self.bins: list[dict] = []
        self.setFixedHeight(height)
        self.setMouseTracking(True)
        self._bands: list[QRectF] = []

    def set_bins(self, bins) -> None:
        self.bins = bins or []
        self.update()

    def paintEvent(self, e) -> None:
        t = theme.current()
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        p.setFont(theme.ui_font(10.5))
        W, H = self.width(), self.height()
        total = sum(b["count"] for b in self.bins)
        if not total:
            p.setPen(QColor(t.text3))
            p.drawText(self.rect(), Qt.AlignmentFlag.AlignCenter, "No completed requests in this range.")
            return
        pad_l, pad_r, pad_t, pad_b = 30, 6, 16, 22
        plot_w, plot_h = W - pad_l - pad_r, H - pad_t - pad_b
        top, step = nice_max(max(b["count"] for b in self.bins), 3)
        y = lambda v: pad_t + plot_h - (v / top) * plot_h  # noqa: E731
        v = 0.0
        while v <= top + 1e-9:
            yy = round(y(v)) + 0.5
            p.setPen(QPen(QColor(t.axis if v == 0 else t.grid), 1))
            p.drawLine(QPointF(pad_l, yy), QPointF(W - pad_r, yy))
            p.setPen(QColor(t.text3))
            p.drawText(QRectF(0, yy - 8, pad_l - 5, 16), Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter, fmt_num(v))
            v += step
        band = plot_w / len(self.bins)
        bar = max(2.0, min(24.0, band * 0.62))
        tallest = max(b["count"] for b in self.bins)
        self._bands = []
        for i, b in enumerate(self.bins):
            cx = pad_l + band * i + band / 2
            if b["count"] > 0:
                p.fillPath(rounded_top(cx - bar / 2, y(b["count"]), bar, pad_t + plot_h - y(b["count"])), QColor(t.series1))
                if b["count"] == tallest:
                    p.setPen(QColor(t.text2))
                    p.drawText(QRectF(cx - 30, y(b["count"]) - 16, 60, 14), Qt.AlignmentFlag.AlignCenter, fmt_int(b["count"]))
            p.setPen(QColor(t.text3))
            p.drawText(QRectF(cx - 34, H - 18, 68, 16), Qt.AlignmentFlag.AlignCenter, b["label"])
            self._bands.append(QRectF(pad_l + band * i, pad_t, band, plot_h))

    def mouseMoveEvent(self, e) -> None:
        idx = next((i for i, r in enumerate(self._bands) if r.contains(e.position())), -1)
        if idx < 0:
            QToolTip.hideText()
            return
        b = self.bins[idx]
        QToolTip.showText(e.globalPosition().toPoint(), f"<b>{b['label']} tokens</b><br>{fmt_int(b['count'])} requests", self)
