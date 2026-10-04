"""Renders Swarm Dispatch's icon sources from the desktop app's icon (the bolt on green), so
the two apps look like one family. Writes assets/icon/icon.png (full bleed: iOS and older
Android round or square it themselves) and assets/icon/foreground.png (Android's adaptive
icon layer, the bolt inside the safe zone, on the green set in pubspec.yaml).

Run with the desktop app's environment, then regenerate the platform icons:

    desktop/.venv/bin/python mobile/tool/render_icon.py
    cd mobile && dart run flutter_launcher_icons
"""

from pathlib import Path

from PySide6.QtCore import QByteArray, QRectF
from PySide6.QtGui import QColor, QGuiApplication, QImage, QPainter
from PySide6.QtSvg import QSvgRenderer

GREEN, INK = "#8ccf2e", "#0b0d06"
BOLT = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" fill="#0b0d06"/></svg>'
OUT = Path(__file__).resolve().parent.parent / "assets" / "icon"


def render(path: Path, background: str | None, bolt_share: float, size: int = 1024) -> None:
    img = QImage(size, size, QImage.Format.Format_ARGB32)
    img.fill(QColor(background) if background else QColor(0, 0, 0, 0))
    p = QPainter(img)
    p.setRenderHint(QPainter.RenderHint.Antialiasing)
    b = size * bolt_share
    QSvgRenderer(QByteArray(BOLT)).render(p, QRectF((size - b) / 2, (size - b) / 2, b, b))
    p.end()
    if not img.save(str(path)):
        raise SystemExit(f"could not write {path}")
    print(f"wrote {path}")


if __name__ == "__main__":
    import os
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    app = QGuiApplication([])
    OUT.mkdir(parents=True, exist_ok=True)
    render(OUT / "icon.png", GREEN, 0.56)            # the same proportions as the desktop icon's square
    render(OUT / "foreground.png", None, 0.40)       # Android masks to the middle ~61%
