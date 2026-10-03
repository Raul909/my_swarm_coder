"""Asynchronous client for the Swarm IDE server, on Qt's own network stack.

Everything runs on the Qt event loop — no threads, no blocking calls — so the window
stays responsive while a model streams. A "keep me signed in" token is stored in the
OS keychain (macOS Keychain / Windows Credential Manager) via `keyring`.
"""

from __future__ import annotations

import json
import os
from typing import Any, Callable

from PySide6.QtCore import QByteArray, QObject, QUrl, Signal
from PySide6.QtNetwork import QNetworkAccessManager, QNetworkReply, QNetworkRequest

KEYRING_SERVICE = "Swarm IDE"


class ApiError(Exception):
    def __init__(self, message: str, status: int = 0, body: Any = None):
        super().__init__(message)
        self.status = status
        self.body = body or {}


class Call(QObject):
    """A pending request. `.ok(cb)` / `.err(cb)` attach handlers; both fire once."""

    succeeded = Signal(object)
    failed = Signal(object)

    def __init__(self, parent: QObject):
        super().__init__(parent)
        self._done = False

    def ok(self, cb: Callable[[Any], None]) -> "Call":
        self.succeeded.connect(cb)
        return self

    def err(self, cb: Callable[[ApiError], None]) -> "Call":
        self.failed.connect(cb)
        return self


class Stream(QObject):
    """A streaming POST that yields parsed SSE `data:` events."""

    event = Signal(dict)
    finished = Signal()
    failed = Signal(object)

    def __init__(self, reply: QNetworkReply, parent: QObject):
        super().__init__(parent)
        self.reply = reply
        self._buf = b""
        self._status_checked = False
        reply.readyRead.connect(self._read)
        reply.finished.connect(self._finish)

    def abort(self) -> None:
        if self.reply.isRunning():
            self.reply.abort()

    def _read(self) -> None:
        status = self.reply.attribute(QNetworkRequest.Attribute.HttpStatusCodeAttribute) or 0
        if status >= 400:
            return  # body read in _finish
        self._buf += bytes(self.reply.readAll().data())
        while b"\n\n" in self._buf:
            frame, self._buf = self._buf.split(b"\n\n", 1)
            for line in frame.split(b"\n"):
                if not line.startswith(b"data:"):
                    continue
                data = line[5:].strip()
                if not data or data == b"[DONE]":
                    continue
                try:
                    self.event.emit(json.loads(data))
                except ValueError:
                    continue

    def _finish(self) -> None:
        status = self.reply.attribute(QNetworkRequest.Attribute.HttpStatusCodeAttribute) or 0
        if self.reply.error() == QNetworkReply.NetworkError.OperationCanceledError:
            self.failed.emit(ApiError("Stopped", 499))
        elif status >= 400:
            body = _json(bytes(self.reply.readAll().data()))
            self.failed.emit(ApiError(body.get("error") or f"HTTP {status}", status, body))
        elif self.reply.error() != QNetworkReply.NetworkError.NoError and not status:
            self.failed.emit(ApiError(self.reply.errorString(), 0))
        else:
            self._read()
            self.finished.emit()
        self.reply.deleteLater()
        self.deleteLater()


def _json(raw: bytes) -> dict:
    try:
        v = json.loads(raw.decode("utf-8") or "null")
        return v if isinstance(v, dict) else {"data": v}
    except (ValueError, UnicodeDecodeError):
        return {"error": raw[:300].decode("utf-8", "replace")}


class Api(QObject):
    auth_required = Signal(str)

    def __init__(self, base_url: str, keyring_account: str = "embedded"):
        super().__init__()
        self.base = base_url.rstrip("/")
        self.keyring_account = keyring_account
        self.nam = QNetworkAccessManager(self)
        self.token: str | None = self._load_token()

    # ── auth token ──────────────────────────────────────────────────────────
    def _load_token(self) -> str | None:
        if os.environ.get("SWARM_NO_KEYRING"):
            return None
        try:
            import keyring
            return keyring.get_password(KEYRING_SERVICE, self.keyring_account)
        except Exception:  # no keychain backend — fine, sign-in just is not remembered
            return None

    def remember_token(self, token: str | None) -> None:
        self.token = token
        if os.environ.get("SWARM_NO_KEYRING"):
            return
        try:
            import keyring
            if token:
                keyring.set_password(KEYRING_SERVICE, self.keyring_account, token)
            else:
                keyring.delete_password(KEYRING_SERVICE, self.keyring_account)
        except Exception:
            pass

    # ── requests ────────────────────────────────────────────────────────────
    def url(self, path: str) -> str:
        return f"{self.base}{path}"

    def _request(self, path: str, content_type: bool = False) -> QNetworkRequest:
        req = QNetworkRequest(QUrl(self.url(path)))
        if content_type:
            req.setHeader(QNetworkRequest.KnownHeaders.ContentTypeHeader, "application/json")
        if self.token:
            req.setRawHeader(b"Authorization", f"Bearer {self.token}".encode())
        req.setTransferTimeout(0)
        return req

    def call(self, method: str, path: str, body: Any = None, timeout_ms: int = 30000) -> Call:
        c = Call(self)
        req = self._request(path, content_type=body is not None)
        req.setTransferTimeout(timeout_ms)
        payload = QByteArray(json.dumps(body).encode()) if body is not None else QByteArray()
        reply = self.nam.sendCustomRequest(req, method.encode(), payload)

        def done() -> None:
            status = reply.attribute(QNetworkRequest.Attribute.HttpStatusCodeAttribute) or 0
            data = _json(bytes(reply.readAll().data()))
            reply.deleteLater()
            if status == 401 and data.get("code") == "AUTH_REQUIRED":
                self.auth_required.emit(data.get("error") or "Sign in required")
            if status == 0:
                c.failed.emit(ApiError(reply.errorString() or "Server unreachable", 0))
            elif status >= 400 or data.get("success") is False and data.get("error"):
                c.failed.emit(ApiError(data.get("error") or f"HTTP {status}", status, data))
            else:
                c.succeeded.emit(data)
            c.deleteLater()               # polling would otherwise pile these up on the Api

        reply.finished.connect(done)
        return c

    def get(self, path: str, **kw) -> Call:
        return self.call("GET", path, **kw)

    def post(self, path: str, body: Any = None, **kw) -> Call:
        return self.call("POST", path, body if body is not None else {}, **kw)

    def put(self, path: str, body: Any, **kw) -> Call:
        return self.call("PUT", path, body, **kw)

    def patch(self, path: str, body: Any, **kw) -> Call:
        return self.call("PATCH", path, body, **kw)

    def delete(self, path: str, body: Any = None, **kw) -> Call:
        return self.call("DELETE", path, body, **kw)

    def stream(self, path: str, body: Any, headers: dict | None = None) -> Stream:
        req = self._request(path, content_type=True)
        req.setRawHeader(b"Accept", b"text/event-stream")
        for k, v in (headers or {}).items():
            req.setRawHeader(k.encode(), str(v).encode())
        reply = self.nam.post(req, QByteArray(json.dumps(body).encode()))
        return Stream(reply, self)

    def ws_url(self, path: str) -> str:
        return self.base.replace("http://", "ws://").replace("https://", "wss://") + path
