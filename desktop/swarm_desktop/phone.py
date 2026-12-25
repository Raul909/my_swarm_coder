"""Connect a phone: let phones on this network reach the embedded server, and give the
page an address and a QR code for the Swarm Dispatch app or a phone's browser.

With phone access on, the server listens on every interface, at the port it always uses
(server.pick_port), so a paired phone keeps working across launches. The server makes
every request from a phone sign in, and accounts can only be created on this computer.
The page (Settings → Phone) draws the controls; this module only answers questions.
"""

from __future__ import annotations

import http.client
import ipaddress
import socket
import sys
import threading

import segno

FIREWALL_HELP = {
    "darwin": "In System Settings → Network → Firewall → Options, allow incoming connections for \"node\", "
              "which is Swarm IDE's server.",
    "win32": "In Windows Security → Firewall & network protection → Allow an app through firewall, tick "
             "\"Node.js JavaScript Runtime\" for private and for public networks: Windows counts a new "
             "Wi-Fi as public.",
}


def _by_name() -> list[str]:
    """The addresses this computer's name stands for. On a network that does not know the name, the
    system goes on asking for many seconds. The page is not kept waiting for that."""
    found: list[str] = []

    def look() -> None:
        try:
            found.extend(info[4][0] for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET))
        except OSError:
            pass
    asking = threading.Thread(target=look, daemon=True)
    asking.start()
    asking.join(1)
    return list(found)


def lan_addresses() -> list[str]:
    """Private IPv4 addresses a phone on the same network could use, the default route's first."""
    found: list[str] = []
    try:   # the address the OS would send from; connecting a UDP socket sends no packet
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            found.append(s.getsockname()[0])
    except OSError:
        pass
    for a in _by_name():
        if a not in found:
            found.append(a)
    out = []
    for a in found:
        ip = ipaddress.ip_address(a)
        if ip.is_private and not ip.is_loopback and not ip.is_link_local:
            out.append(a)
    return out


def qr_svg(text: str) -> str:
    """A QR code phone cameras read: black on white whatever the theme, with the four-module
    quiet zone the standard asks for. Always a full QR code: segno.make() would pick a Micro QR
    for short text, which phone cameras do not read."""
    return segno.make_qr(text, error="m").svg_inline(scale=5, border=4, dark="#000000", light="#ffffff")


def blocked(server) -> bool:
    """Does a firewall on this computer keep phones out? The one of macOS also stops what the Mac
    sends to its own network address, so asking the server there tells. The one of Windows lets
    that through, so there the answer is always no."""
    addrs = lan_addresses() if server.lan and sys.platform == "darwin" else []
    if not addrs:
        return False
    ask = http.client.HTTPConnection(addrs[0], server.port, timeout=2)
    try:
        ask.request("GET", "/api/ping")
        ask.getresponse()
        return False
    except (OSError, http.client.HTTPException):
        return True
    finally:
        ask.close()


def status(server) -> dict:
    """What Settings → Phone shows."""
    addrs = lan_addresses() if server.lan else []
    urls = [f"http://{a}:{server.port}/mobile/" for a in addrs]
    return {
        "enabled": bool(server.lan),
        "external": bool(server.external),
        "port": server.port,
        "addresses": urls,
        "qr": qr_svg(urls[0]) if urls else None,
        "firewallHelp": FIREWALL_HELP.get(sys.platform, ""),
    }
