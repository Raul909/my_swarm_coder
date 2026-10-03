"""Connect a phone: let phones on this network reach the embedded server, and show the
address and a QR code for the Swarm Dispatch app, or for a phone's browser.

With phone access on, the server listens on every interface at a fixed port
(server.phone_port), so a paired phone keeps working across launches. The server makes
every request from a phone sign in, and accounts can only be created on this computer
(server/auth/guard.js).
"""

from __future__ import annotations

import ipaddress
import socket
import sys

import segno
from PySide6.QtCore import QUrl
from PySide6.QtGui import QColor, QGuiApplication, QImage, QPainter, QPixmap
from PySide6.QtNetwork import QAbstractSocket, QNetworkAccessManager, QNetworkInterface, QNetworkRequest
from PySide6.QtWidgets import QCheckBox, QComboBox, QDialog, QFrame, QLabel, QWidget

from .server import set_phone_access
from .widgets import Card, button, hbox, label, vbox

FIREWALL_HELP = {
    "darwin": "On a Mac, open System Settings → Network → Firewall → Options and set Swarm IDE's server "
              "(“node”) to allow incoming connections.",
    "win32": "On Windows, allow Node.js on private networks in Windows Security → Firewall & network "
             "protection → Allow an app through firewall.",
}


def lan_addresses() -> list[str]:
    """IPv4 addresses a phone on the same network could use, the default route's first."""
    found: list[str] = []
    try:   # the address the OS would send from; connecting a UDP socket sends no packet
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            found.append(s.getsockname()[0])
    except OSError:
        pass
    flag = QNetworkInterface.InterfaceFlag
    for iface in QNetworkInterface.allInterfaces():
        f = iface.flags()
        if not (f & flag.IsUp and f & flag.IsRunning) or f & flag.IsLoopBack:
            continue
        for entry in iface.addressEntries():
            ip = entry.ip()
            if ip.protocol() != QAbstractSocket.NetworkLayerProtocol.IPv4Protocol:
                continue
            a = ip.toString()
            if ipaddress.ip_address(a).is_private and a not in found:
                found.append(a)
    return [a for a in found if not (ipaddress.ip_address(a).is_loopback or ipaddress.ip_address(a).is_link_local)]


def qr_pixmap(text: str, size: int = 200) -> QPixmap:
    """A QR code phone cameras can read: black on white whatever the theme, with the
    four-module quiet zone the standard asks for. Always a full QR code; segno would
    otherwise pick a Micro QR for short text, which phone cameras do not read."""
    matrix = list(segno.make_qr(text, error="m").matrix)
    quiet, dpr = 4, 2
    modules = len(matrix) + 2 * quiet
    unit = max(1, size * dpr // modules)
    img = QImage(unit * modules, unit * modules, QImage.Format.Format_RGB32)
    img.fill(QColor("#ffffff"))
    p = QPainter(img)
    for y, row in enumerate(matrix):
        for x, dark in enumerate(row):
            if dark:
                p.fillRect((x + quiet) * unit, (y + quiet) * unit, unit, unit, QColor("#000000"))
    p.end()
    pm = QPixmap.fromImage(img)
    pm.setDevicePixelRatio(dpr)
    return pm


class PhoneDialog(QDialog):
    def __init__(self, win):
        super().__init__(win)
        self.win = win
        self.url = ""
        self._nam = QNetworkAccessManager(self)
        self.setWindowTitle("Connect a phone")
        self.setModal(True)
        self.setMinimumWidth(580)

        intro = label("Send tasks to this computer from your phone, with the Swarm Dispatch app or any phone "
                      "browser. The phone must be on the same network, and Swarm IDE must stay open.", "Muted", wrap=True)
        self.toggle = QCheckBox("Let phones on this network connect")
        self.toggle.setChecked(win.server.lan)
        self.toggle.toggled.connect(self._toggle)
        note = label("Turning this on or off restarts the server, which ends open terminals and running "
                     "Claude Code turns.", "Hint", wrap=True)
        if win.server_url:
            self.toggle.setEnabled(False)
            note.setText("This window uses a server started elsewhere. To let phones reach that one, "
                         "start it with npm run dev:lan.")

        self.qr = QLabel()
        self.qr.setFixedSize(200, 200)
        self.address = label("", "H2", selectable=True)
        self.others = QComboBox()
        self.others.currentTextChanged.connect(lambda a: a and self._show(a))
        self.copy_btn = button("Copy address", icon_name="copy", on=lambda: QGuiApplication.clipboard().setText(self.url))
        self.reach = label("", "Hint", wrap=True)
        card = Card(padding=16, spacing=12)
        card.add(hbox(self.qr, vbox(label("ADDRESS", "SectionTitle"), self.address, self.others, hbox(self.copy_btn, "stretch"),
                                    self.reach, "stretch", spacing=8), spacing=18))
        steps = label("1.  Get the app. Android: install Swarm Dispatch, the .apk on the latest release. "
                      "iPhone: open the address in Safari, then Share → Add to Home Screen.\n"
                      "2.  In the app, scan this code or type the address.\n"
                      "3.  Sign in with your Swarm IDE account.", wrap=True)
        self.account = QFrame()
        self.account.setObjectName("NoticeWarn")
        self.account.setLayout(hbox(label("Phones have to sign in, and there is no account yet.", wrap=True), "stretch",
                                    button("Create account…", on=self._create_account), margins=(12, 8, 8, 8)))
        self.on_box = QWidget()
        self.on_box.setLayout(vbox(card, steps, self.account, spacing=12))

        done = button("Done", "primary", on=self.accept)
        self.setLayout(vbox(intro, self.toggle, note, self.on_box, hbox("stretch", done), spacing=12, margins=(20, 18, 20, 16)))
        win.server.ready.connect(self._restarted)
        self.finished.connect(lambda _r: win.server.ready.disconnect(self._restarted))
        self._paint()

    # ── state ────────────────────────────────────────────────────────────────
    def _toggle(self, on: bool) -> None:
        set_phone_access(on)
        self.toggle.setEnabled(False)
        self.reach.setText("Restarting the server…")
        self.win.restart_server()

    def _restarted(self, _url: str) -> None:
        self.toggle.setEnabled(True)
        self._paint()

    def _paint(self) -> None:
        on = self.win.server.lan and not self.win.server_url
        self.on_box.setVisible(on)
        self.adjustSize()
        if not on:
            return
        self.account.setVisible(not self.win.auth.status.get("hasUsers"))
        addresses = lan_addresses()
        self.others.blockSignals(True)
        self.others.clear()
        self.others.addItems(addresses)
        self.others.setVisible(len(addresses) > 1)
        self.others.blockSignals(False)
        if addresses:
            self._show(addresses[0])
        else:
            self.url = ""
            self.address.setText("Not connected to a network")
            self.qr.clear()
            self.reach.setText("Connect this computer to Wi-Fi or Ethernet, then open this window again.")

    def _show(self, ip: str) -> None:
        self.url = f"http://{ip}:{self.win.server.port}"
        self.address.setText(self.url)
        self.qr.setPixmap(qr_pixmap(f"{self.url}/mobile/"))
        self._check(self.url)

    def _check(self, url: str) -> None:
        """Ask this computer's own LAN address for /api/ping. A firewall that blocks the
        server (macOS blocks even this machine's own address) shows up here."""
        self.reach.setText("Checking that this address answers…")
        req = QNetworkRequest(QUrl(f"{url}/api/ping"))
        req.setTransferTimeout(3000)
        reply = self._nam.get(req)

        def done() -> None:
            ok = reply.attribute(QNetworkRequest.Attribute.HttpStatusCodeAttribute) == 200
            reply.deleteLater()
            if url != self.url:
                return                    # another address was picked meanwhile
            self.reach.setText("This computer answers at this address." if ok else
                               "This computer did not answer at this address, so a firewall is probably blocking "
                               "Swarm IDE's server. " + FIREWALL_HELP.get(sys.platform, ""))
        reply.finished.connect(done)

    def _create_account(self) -> None:
        if self.win.auth.create_account():
            self.win.auth.load(lambda _s: self._paint())
