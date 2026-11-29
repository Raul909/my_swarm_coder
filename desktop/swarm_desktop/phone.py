"""Connect a phone: let phones on this network reach the embedded server, and give the
page an address and a QR code for the Swarm Dispatch app or a phone's browser.

With phone access on, the server listens on every interface at a remembered port
(server.pick_port), so a paired phone keeps working across launches. The server makes
every request from a phone sign in, and accounts can only be created on this computer.
The page (Settings → Phone) draws the controls; this module only answers questions.
"""

from __future__ import annotations

import ipaddress
import socket
import sys

import segno

FIREWALL_HELP = {
    "darwin": "If the phone cannot connect: System Settings → Network → Firewall → Options, and allow "
              "incoming connections for Swarm IDE's server (\"node\").",
    "win32": "If the phone cannot connect: Windows Security → Firewall & network protection → Allow an "
             "app through firewall, and allow Node.js on private networks.",
}


def lan_addresses() -> list[str]:
    """Private IPv4 addresses a phone on the same network could use, the default route's first."""
    found: list[str] = []
    try:   # the address the OS would send from; connecting a UDP socket sends no packet
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            found.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            a = info[4][0]
            if a not in found:
                found.append(a)
    except OSError:
        pass
    out = []
    for a in found:
        ip = ipaddress.ip_address(a)
        if ip.is_private and not ip.is_loopback and not ip.is_link_local:
            out.append(a)
    return out


def qr_svg(text: str) -> str:
    """A QR code phone cameras read: black on white whatever the theme, with the four-module
    quiet zone the standard asks for. Always a full QR code (segno would otherwise pick a
    Micro QR for short text, which phone cameras do not read)."""
    return segno.make_qr(text, error="m", micro=False).svg_inline(scale=5, border=4, dark="#000000", light="#ffffff")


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
