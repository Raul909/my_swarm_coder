"""Usage dashboard: tokens over time, per provider / mode / model, the size of every prompt,
latency, and the Claude subscription windows — all from the server's usage ledger."""

from __future__ import annotations

import time

from PySide6.QtCore import Qt, QTimer, Signal
from PySide6.QtGui import QColor, QFont
from PySide6.QtWidgets import (QAbstractItemView, QFrame, QGridLayout, QHeaderView, QMessageBox, QScrollArea,
                               QStackedWidget, QTableWidget, QTableWidgetItem, QWidget)

from . import theme
from .charts import HBars, Histogram, StackedColumns
from .claude import meter
from .widgets import (Card, Segmented, badge, button, clear, fmt_ago, fmt_int, fmt_ms, fmt_num, fmt_pct, fmt_usd,
                      hbox, label, vbox)

RANGES = [("1h", "Last hour"), ("24h", "Last 24 hours"), ("7d", "Last 7 days"), ("30d", "Last 30 days"), ("90d", "Last 90 days")]
SERIES = [("promptTokens", "Input", "series1"), ("completionTokens", "Output", "series2")]
KIND_NAMES = {"chat": "Chat", "moa": "Multi-agent", "claude": "Claude Code", "dispatch": "Phone dispatch"}


def bucket_label(t_ms: float, bucket_ms: float) -> str:
    lt = time.localtime(t_ms / 1000)
    if bucket_ms >= 86400e3:
        return time.strftime("%b %d", lt)
    return time.strftime("%H:%M", lt)


def bucket_text(bucket_ms: float) -> str:
    if bucket_ms >= 86400e3:
        n = round(bucket_ms / 86400e3)
        return f"{n} day{'s' if n > 1 else ''}"
    if bucket_ms >= 3600e3:
        n = round(bucket_ms / 3600e3)
        return f"{n} hour{'s' if n > 1 else ''}"
    return f"{round(bucket_ms / 60e3)} minutes"


def table(columns: list[tuple[str, bool]], rows: list[list], max_rows: int = 40) -> QTableWidget:
    """columns: [(title, right_aligned)]; rows: lists of str or (str, tooltip, color)."""
    tw = QTableWidget(min(len(rows), max_rows), len(columns))
    tw.setHorizontalHeaderLabels([c[0] for c in columns])
    tw.verticalHeader().hide()
    tw.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
    tw.setSelectionMode(QAbstractItemView.SelectionMode.NoSelection)
    tw.setFocusPolicy(Qt.FocusPolicy.NoFocus)
    tw.setShowGrid(False)
    tw.setWordWrap(False)
    tw.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
    tw.setFrameShape(QFrame.Shape.NoFrame)
    hh = tw.horizontalHeader()
    hh.setHighlightSections(False)
    for i, (_, right) in enumerate(columns):
        hh.setSectionResizeMode(i, QHeaderView.ResizeMode.ResizeToContents)
        item = tw.horizontalHeaderItem(i)
        item.setTextAlignment((Qt.AlignmentFlag.AlignRight if right else Qt.AlignmentFlag.AlignLeft) | Qt.AlignmentFlag.AlignVCenter)
    hh.setStretchLastSection(False)
    stretch = next((i for i, (_, right) in enumerate(columns) if not right and i > 0), 0)
    hh.setSectionResizeMode(stretch, QHeaderView.ResizeMode.Stretch)
    num_font = theme.ui_font(12)
    try:
        num_font.setFeature(QFont.Tag("tnum"), 1)     # tabular figures, so columns of numbers align
    except (AttributeError, TypeError):
        pass
    for r, row in enumerate(rows[:max_rows]):
        for c, cell in enumerate(row):
            text, tip, color = (cell if isinstance(cell, tuple) else (cell, None, None))
            it = QTableWidgetItem(str(text))
            it.setTextAlignment((Qt.AlignmentFlag.AlignRight if columns[c][1] else Qt.AlignmentFlag.AlignLeft) | Qt.AlignmentFlag.AlignVCenter)
            if tip:
                it.setToolTip(tip)
            if color:
                it.setForeground(QColor(color))
            if columns[c][1]:
                it.setFont(num_font)
            tw.setItem(r, c, it)
    tw.resizeRowsToContents()
    h = hh.height() + sum(tw.rowHeight(i) for i in range(tw.rowCount())) + 4
    tw.setFixedHeight(max(h, hh.height() + 6))
    return tw


class Tile(QFrame):
    def __init__(self, title: str, hero: bool = False):
        super().__init__()
        self.setObjectName("Card")
        self.value = label("—", "HeroValue" if hero else "StatValue")
        self.detail = label("", "Hint", wrap=True)
        self.setLayout(vbox(label(title, "Muted"), self.value, self.detail, spacing=2, margins=(14, 12, 14, 12)))

    def set(self, value: str, detail: str = "", tip: str | None = None) -> None:
        self.value.setText(value)
        self.detail.setText(detail)
        if tip:
            self.setToolTip(tip)


class UsageView(QWidget):
    toast = Signal(str, str)
    totals_changed = Signal(dict)

    def __init__(self, api):
        super().__init__()
        self.api = api
        self.range = "24h"
        self.data: dict | None = None
        self.show_table = False
        self._inflight = False
        self.timer = QTimer(self, interval=15000, timeout=self.refresh)
        self._debounce = QTimer(self, singleShot=True, interval=700, timeout=self.refresh)

        self.seg = Segmented([(k, k) for k, _ in RANGES], self.range, self._set_range)
        self.updated = label("", "Hint")
        self.table_btn = button("Table", "ghost", "list", "Show the time series as a table", self._toggle_table)
        self.table_btn.setCheckable(True)
        clear_btn = button("Clear history", "ghost", "trash", "Delete every recorded request", self._clear)
        head = hbox(label("Usage", "H1"), self.seg, "stretch", self.updated, button("", "ghost", "refresh", "Refresh", self.refresh), clear_btn, spacing=10)

        self.tiles = {
            "total": Tile("Total tokens", hero=True), "requests": Tile("Requests"), "exact": Tile("Exact counts"),
            "ttft": Tile("First token"), "speed": Tile("Speed"), "cache": Tile("Cache"), "spend": Tile("Claude Code spend"),
        }
        self.kpi_grid = QGridLayout()
        self.kpi_grid.setSpacing(10)
        self._kpi_cols = 0

        # Tokens over time
        self.series_sub = label("", "Muted", wrap=True)
        self.legend = hbox(spacing=14)
        self.columns = StackedColumns(SERIES, 220)
        self.series_stack = QStackedWidget()
        self.series_stack.addWidget(self.columns)
        self.series_table_host = QWidget()
        self.series_table_lay = vbox()
        self.series_table_host.setLayout(self.series_table_lay)
        self.series_stack.addWidget(self.series_table_host)
        series_head = hbox(vbox(label("Tokens over time", "H3"), self.series_sub, spacing=2), self.legend, spacing=16)
        series_head.setStretch(0, 1)
        series_card = Card().add(series_head).add(self.series_stack)

        self.providers = HBars()
        self.dist_sub = label("", "Muted", wrap=True)
        self.hist = Histogram(170)
        self.kinds = HBars()
        self.claude_box = vbox(spacing=10)
        self.models_box = vbox()
        self.recent_box = vbox()

        prov_card = Card().add(label("By provider", "H3")).add(label("Total tokens · hover for latency and reliability", "Muted", wrap=True)).add(self.providers)
        dist_card = Card().add(label("Tokens per request", "H3")).add(self.dist_sub).add(self.hist)
        kind_card = Card().add(label("By mode", "H3")).add(label("Chat, multi-agent, Claude Code and phone dispatch", "Muted", wrap=True)).add(self.kinds)
        claude_card = Card().add(label("Claude subscription", "H3")).add(label("Usage windows reported by Claude Code, per account", "Muted", wrap=True)).add(self.claude_box)
        for c in (prov_card, dist_card, kind_card, claude_card):
            c.lay.addStretch(1)
        models_card = Card().add(label("By model", "H3")).add(label("Top models by tokens in this range", "Muted", wrap=True)).add(self.models_box)
        recent_card = Card().add(label("Recent requests", "H3")).add(label("Every prompt, including failed attempts that triggered a failover", "Muted", wrap=True)).add(self.recent_box)

        self.pairs = QGridLayout()
        self.pairs.setSpacing(12)
        self._pair_cards = [prov_card, dist_card, kind_card, claude_card]
        self._pair_cols = 0

        body = QWidget()
        body.setLayout(vbox(head, self.kpi_grid, series_card, self.pairs, models_card, recent_card, "stretch", spacing=12, margins=(24, 18, 24, 24)))
        body.setMaximumWidth(1280)
        outer = QWidget()
        outer.setLayout(hbox("stretch", body, "stretch", spacing=0))
        outer.layout().setStretch(1, 100)
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        scroll.setWidget(outer)
        self.setLayout(vbox(scroll))
        self._reflow()

    # ── layout ──────────────────────────────────────────────────────────────
    def resizeEvent(self, e) -> None:
        super().resizeEvent(e)
        self._reflow()

    def _reflow(self) -> None:
        w = min(1280, self.width()) - 48
        cols = max(2, min(4, w // 230))
        if cols != self._kpi_cols:
            self._kpi_cols = cols
            for t in self.tiles.values():
                self.kpi_grid.removeWidget(t)
            order = list(self.tiles.values())
            self.kpi_grid.addWidget(order[0], 0, 0, 1, 2)
            r, c = 0, 2
            for t in order[1:]:
                if c >= cols:
                    r, c = r + 1, 0
                self.kpi_grid.addWidget(t, r, c)
                c += 1
            for i in range(4):
                self.kpi_grid.setColumnStretch(i, 1 if i < cols else 0)
        pcols = 2 if w > 820 else 1
        if pcols != self._pair_cols:
            self._pair_cols = pcols
            for i, card in enumerate(self._pair_cards):
                self.pairs.removeWidget(card)
                self.pairs.addWidget(card, i // pcols, i % pcols)

    # ── data ────────────────────────────────────────────────────────────────
    def showEvent(self, e) -> None:
        super().showEvent(e)
        self.refresh()
        self.timer.start()

    def hideEvent(self, e) -> None:
        super().hideEvent(e)
        self.timer.stop()        # no polling while the dashboard is not on screen

    def changed(self) -> None:
        """Something was just used — refresh soon (coalesced) if the dashboard is visible."""
        if self.isVisible():
            self._debounce.start()

    def _set_range(self, r: str) -> None:
        self.range = r
        self.refresh()

    def _toggle_table(self) -> None:
        self.show_table = self.table_btn.isChecked()
        self.paint()

    def _clear(self) -> None:
        if QMessageBox.warning(self, "Clear usage history?", "Every recorded request is deleted from the usage ledger. This cannot be undone.",
                               QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.Cancel) != QMessageBox.StandardButton.Yes:
            return
        self.api.post("/api/usage/clear", {}).ok(lambda _: (self.toast.emit("Usage history cleared", "good"), self.refresh()))

    def refresh(self) -> None:
        if self._inflight:
            return
        self._inflight = True

        def got(d):
            self._inflight = False
            self.data = d
            self.updated.setText(f"Updated {time.strftime('%H:%M:%S')}")
            self.paint()

        def failed(e):
            self._inflight = False
            self.updated.setText(f"Could not load: {e}")
        self.api.get(f"/api/usage/summary?range={self.range}").ok(got).err(failed)

    # ── painting ────────────────────────────────────────────────────────────
    def paint(self) -> None:
        d = self.data
        if not d:
            return
        t, lat, dist = d["totals"], d["latency"], d["distribution"]
        thinking = f" · {fmt_num(t['reasoningTokens'])} thinking" if t.get("reasoningTokens") else ""
        self.tiles["total"].set(fmt_num(t["totalTokens"]), f"{fmt_num(t['promptTokens'])} in · {fmt_num(t['completionTokens'])} out{thinking}", f"{fmt_int(t['totalTokens'])} tokens")
        self.tiles["requests"].set(fmt_int(t["completed"]), f"{fmt_int(t['failed'])} failed attempt{'s' if t['failed'] != 1 else ''} (failovers)" if t["failed"] else "no failures")
        self.tiles["exact"].set(fmt_pct(t["exactShare"]), "reported by the provider; the rest ≈ chars ÷ 4",
                                "Share of completed requests whose token counts came from the provider itself")
        self.tiles["ttft"].set(fmt_ms(lat["ttftP50"]), f"p95 {fmt_ms(lat['ttftP95'])}" if lat.get("ttftP95") else "median time to first token")
        self.tiles["speed"].set(f"{fmt_int(lat['tpsAvg'])} tok/s" if lat.get("tpsAvg") else "—", f"median {fmt_int(lat['tpsP50'])} tok/s" if lat.get("tpsP50") else "average generation speed")
        saved = f" · {fmt_num(t['compressionSavedTokens'])} tokens compressed away" if t.get("compressionSavedTokens") else ""
        self.tiles["cache"].set(fmt_pct(t["cacheHitRate"]), f"{fmt_int(t['cachedResponses'])} answer{'s' if t['cachedResponses'] != 1 else ''} replayed{saved}")
        self.tiles["spend"].set(fmt_usd(t["costUsd"]), "exact, from Claude Code")
        self.totals_changed.emit(t)

        # Tokens over time
        rng = dict(RANGES)[self.range]
        self.series_sub.setText(f"{rng} · one column per {bucket_text(d['bucketMs'])}")
        clear(self.legend)
        th = theme.current()
        for key, lab, color_attr in SERIES:
            sw = QFrame()
            sw.setFixedSize(10, 10)
            sw.setStyleSheet(f"background: {getattr(th, color_attr)}; border-radius: 2px;")
            self.legend.addWidget(sw)
            self.legend.addWidget(label(f"{lab}  {fmt_num(t.get(key, 0))}", "Muted"))
        rows = [{"label": bucket_label(b["t"], d["bucketMs"]), "values": {"promptTokens": b["promptTokens"], "completionTokens": b["completionTokens"]},
                 "requests": b["requests"], "failed": b["failed"]} for b in d["series"]]
        if self.show_table:
            clear(self.series_table_lay)
            busy = [r for r in rows if r["requests"]]
            self.series_table_lay.addWidget(table([("Period", False), ("Requests", True), ("Failed", True), ("Input", True), ("Output", True)],
                                                  [[r["label"], fmt_int(r["requests"]), fmt_int(r["failed"]), fmt_int(r["values"]["promptTokens"]),
                                                    fmt_int(r["values"]["completionTokens"])] for r in busy])
                                            if busy else label("No usage in this range yet.", "Muted"))
            self.series_stack.setCurrentWidget(self.series_table_host)
            self.series_stack.setFixedHeight(self.series_table_host.sizeHint().height())
        else:
            self.columns.set_data(rows)
            self.series_stack.setCurrentWidget(self.columns)
            self.series_stack.setFixedHeight(self.columns.height())

        def prov_tip(p):
            lines = [f"<b>{p['provider']}</b>", f"{fmt_int(p['totalTokens'])} tokens", f"{fmt_int(p['requests'])} requests",
                     f"{fmt_int(p['failed'])} failed attempts", f"first token p50 {fmt_ms(p['ttftP50'])}",
                     f"avg speed {fmt_int(p['tpsAvg'])} tok/s" if p.get("tpsAvg") else "avg speed —", f"exact counts {fmt_pct(p['exactShare'])}"]
            if p.get("costUsd"):
                lines.append(f"cost {fmt_usd(p['costUsd'])}")
            return "<br>".join(lines)
        self.providers.set_rows([(p["provider"], p["totalTokens"], prov_tip(p)) for p in d["byProvider"] if p["provider"] != "cache"])

        self.dist_sub.setText(f"median {fmt_num(dist['totalP50'])} · p90 {fmt_num(dist['totalP90'])} · largest {fmt_num(dist['totalMax'])} tokens (input + output)"
                              if dist.get("totalP50") else "Input + output tokens per completed request")
        self.hist.set_bins(dist.get("histogram") or [])

        self.kinds.set_rows([(KIND_NAMES.get(k["kind"], k["kind"]), k["totalTokens"],
                              f"<b>{KIND_NAMES.get(k['kind'], k['kind'])}</b><br>{fmt_int(k['requests'])} requests<br>{fmt_int(k['promptTokens'])} input<br>{fmt_int(k['completionTokens'])} output"
                              + (f"<br>cost {fmt_usd(k['costUsd'])}" if k.get("costUsd") else ""))
                             for k in d["byKind"]])

        self._paint_claude(d.get("claude") or {})

        clear(self.models_box)
        if d["byModel"]:
            self.models_box.addWidget(table(
                [("Model", False), ("Requests", True), ("Input", True), ("Output", True), ("First token p50", True), ("Speed", True), ("Exact", True), ("Cost", True)],
                [[(f"{m['provider']} · {m['model']}", f"{m['provider']} · {m['model']}", None), fmt_int(m["requests"]), fmt_int(m["promptTokens"]),
                  fmt_int(m["completionTokens"]), fmt_ms(m["ttftP50"]), f"{fmt_int(m['tpsAvg'])}/s" if m.get("tpsAvg") else "—",
                  fmt_pct(m["exactShare"]), fmt_usd(m["costUsd"]) if m.get("costUsd") else "—"] for m in d["byModel"]]))
        else:
            self.models_box.addWidget(label("No calls in this range.", "Muted"))

        clear(self.recent_box)
        if d["recent"]:
            def result(r):
                if not r["ok"]:
                    return (f"HTTP {r['status']}" if r.get("status") else "failed", r.get("error") or None, th.critical)
                if r.get("cached"):
                    return ("cached", None, th.text2)
                if r.get("failover"):
                    return ("ok after failover", None, th.warning)
                return ("ok", None, th.good)

            def tok(r, key):
                return f"{'' if r.get('exact') else '≈'}{fmt_int(r[key])}" if r["ok"] else "—"
            self.recent_box.addWidget(table(
                [("When", False), ("Mode", False), ("Model", False), ("Result", False), ("Input", True), ("Output", True), ("First token", True), ("Speed", True), ("Cost", True)],
                [[fmt_ago(r["t"]), KIND_NAMES.get(r["kind"], r["kind"]), (f"{r['provider']} · {r['model']}", f"{r['provider']} · {r['model']}", None), result(r),
                  tok(r, "promptTokens"), tok(r, "completionTokens"), fmt_ms(r.get("ttftMs")), f"{fmt_int(r['tps'])}/s" if r.get("tps") else "—",
                  fmt_usd(r["costUsd"]) if r.get("costUsd") else "—"] for r in d["recent"]]))
        else:
            self.recent_box.addWidget(label("Nothing yet — send a message and it appears here.", "Muted"))

    def _paint_claude(self, c: dict) -> None:
        clear(self.claude_box)
        entries = list((c.get("accounts") or {}).items())
        if not entries and c.get("rateLimit"):
            entries = [("Claude", c["rateLimit"])]
        if not entries:
            self.claude_box.addWidget(label("Appears after the first Claude Code request — the windows come from Claude Code itself.", "Muted", wrap=True))
            return
        for d, rl in entries:
            name = d.rstrip("/").split("/")[-1]
            name = name[len(".claude"):].lstrip("-") if name.startswith(".claude") else name
            w = rl.get("unifiedWindows") or {}
            box = QWidget()
            rows = [hbox(label(name or "default", "H3"), label(f"updated {fmt_ago(rl.get('at'))}", "Hint"), "stretch"),
                    meter("5-hour window", w.get("five_hour")), meter("7-day window", w.get("seven_day"))]
            if rl.get("status") == "rejected":
                rows.append(badge("Limit reached — switch accounts in Claude Code to keep going", "warn"))
            box.setLayout(vbox(*rows, spacing=4))
            self.claude_box.addWidget(box)
