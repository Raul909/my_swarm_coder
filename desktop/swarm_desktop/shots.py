"""Screenshot tour for automated checks: `--screenshot DIR` opens each view once the
workspace has loaded, saves a PNG of the window, then quits."""

from __future__ import annotations

from pathlib import Path

from PySide6.QtCore import QTimer
from PySide6.QtWidgets import QApplication

TOUR = ["chat", "claude", "files", "usage", "keys"]


def schedule(win, outdir: str, settle_ms: int = 2500) -> None:
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    steps = list(TOUR)

    def wait_ready(tries: int = 0) -> None:
        if getattr(win, "_booted", False) or tries > 120:
            QTimer.singleShot(settle_ms, step)
        else:
            if tries == 0 or tries % 20 == 0:
                win.grab().save(str(out / "00-splash.png"))
            QTimer.singleShot(500, lambda: wait_ready(tries + 1))

    def step() -> None:
        if not getattr(win, "_booted", False):
            win.grab().save(str(out / "00-failed.png"))
            QApplication.instance().exit(3)
            return
        if not steps:
            win.toggle_terminal(True)
            QTimer.singleShot(settle_ms, finish)
            return
        key = steps.pop(0)
        win.show_view(key)
        QTimer.singleShot(settle_ms, lambda: (win.grab().save(str(out / f"{TOUR.index(key) + 1:02d}-{key}.png")), step()))

    def finish() -> None:
        win.grab().save(str(out / "06-terminal.png"))
        QApplication.instance().quit()

    wait_ready()
