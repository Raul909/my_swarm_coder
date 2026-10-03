"""API keys and the account that keeps them.

Signed in, every key typed here is saved to the account's encrypted vault on the server
and loads whenever the account signs in. Signed out, keys go to this computer's .env, as
with `npm run dev`. Keys are only ever shown masked."""

from __future__ import annotations

from PySide6.QtCore import QObject, Qt, QUrl, Signal
from PySide6.QtGui import QDesktopServices
from PySide6.QtWidgets import (QCheckBox, QDialog, QDialogButtonBox, QFormLayout, QFrame, QGridLayout, QLineEdit,
                               QMessageBox, QScrollArea, QWidget)

from . import theme
from .icons import icon
from .widgets import Card, badge, button, clear, fmt_int, fmt_num, hbox, label, vbox

HIDDEN = ("claude", "ollama")


class AuthDialog(QDialog):
    """Sign in or create an account. On success `self.result_data` holds the server reply."""

    def __init__(self, parent, api, register: bool, can_register: bool):
        super().__init__(parent)
        self.api = api
        self.register = register
        self.result_data: dict | None = None
        self.switch_to_register = False
        self.setWindowTitle("Create account" if register else "Sign in")
        self.setModal(True)
        self.setMinimumWidth(420)
        self.user = QLineEdit()
        self.user.setPlaceholderText("username")
        self.pw = QLineEdit()
        self.pw.setEchoMode(QLineEdit.EchoMode.Password)
        self.pw2 = QLineEdit()
        self.pw2.setEchoMode(QLineEdit.EchoMode.Password)
        self.remember = QCheckBox("Keep me signed in on this computer")
        self.remember.setChecked(True)
        self.error = label("", "NoticeCrit", wrap=True)
        self.error.hide()
        form = QFormLayout()
        form.setSpacing(10)
        form.addRow("Username", self.user)
        form.addRow("Password", self.pw)
        if register:
            form.addRow("Confirm", self.pw2)
        intro = label("Your account keeps the API keys you add, encrypted with your password, and loads them whenever you sign in. "
                      "It lives on this computer — nothing is sent anywhere." if register else
                      "Signing in loads every API key saved to your account.", "Muted", wrap=True)
        hint = label("At least 8 characters. It cannot be recovered — it is the key to your saved API keys.", "Hint", wrap=True) if register else None
        buttons = QDialogButtonBox()
        self.ok = buttons.addButton("Create account" if register else "Sign in", QDialogButtonBox.ButtonRole.AcceptRole)
        self.ok.setObjectName("Primary")
        if not register and can_register:
            alt = buttons.addButton("Create account instead", QDialogButtonBox.ButtonRole.ActionRole)
            alt.clicked.connect(self._to_register)
        buttons.addButton(QDialogButtonBox.StandardButton.Cancel)
        buttons.accepted.connect(self._submit)
        buttons.rejected.connect(self.reject)
        self.setLayout(vbox(intro, form, hint, self.remember, self.error, buttons, spacing=12, margins=(20, 18, 20, 16)))
        self.user.setFocus()

    def _to_register(self) -> None:
        self.switch_to_register = True
        self.reject()

    def _fail(self, msg: str) -> None:
        self.error.setText(msg)
        self.error.show()
        self.ok.setEnabled(True)

    def _submit(self) -> None:
        u, p = self.user.text().strip(), self.pw.text()
        if not u or not p:
            self._fail("Enter a username and password.")
            return
        if self.register and p != self.pw2.text():
            self._fail("The passwords do not match.")
            return
        self.ok.setEnabled(False)
        path = "/api/auth/register" if self.register else "/api/auth/login"

        def done(d):
            tok = d.get("token")
            if self.remember.isChecked():
                self.api.remember_token(tok)       # OS keychain
            else:
                self.api.remember_token(None)
                self.api.token = tok               # this run only
            self.result_data = d
            self.accept()
        self.api.post(path, {"username": u, "password": p, "remember": self.remember.isChecked()}).ok(done).err(lambda e: self._fail(str(e)))


class Auth(QObject):
    """Account state shared by the window, the keys view and the status bar."""

    changed = Signal(dict)
    toast = Signal(str, str)

    def __init__(self, api, parent_widget_getter):
        super().__init__()
        self.api = api
        self.status: dict = {}
        self._parent = parent_widget_getter

    @property
    def user(self) -> dict | None:
        return self.status.get("user")

    def load(self, then=None) -> None:
        def got(d):
            self.status = d
            self.changed.emit(d)
            if then:
                then(d)
        self.api.get("/api/auth/status").ok(got).err(lambda e: then and then(self.status))

    def sign_in(self) -> bool:
        dlg = AuthDialog(self._parent(), self.api, register=False, can_register=bool(self.status.get("canRegister")))
        dlg.exec()
        if dlg.switch_to_register:
            return self.create_account()
        if dlg.result_data:
            self.load()
            self.toast.emit(f"Signed in as {dlg.result_data['user']['username']} — your keys are loaded", "good")
            return True
        return False

    def create_account(self) -> bool:
        dlg = AuthDialog(self._parent(), self.api, register=True, can_register=True)
        dlg.exec()
        if not dlg.result_data:
            return False
        self.load(lambda _d: self._offer_import())
        self.toast.emit(f"Account created — keys you add are now saved to {dlg.result_data['user']['username']}", "good")
        return True

    def _offer_import(self) -> None:
        def got(k):
            machine = [r for p, rows in (k.get("accounts") or {}).items() if p not in HIDDEN for r in rows if not r.get("mine")]
            if not machine:
                return
            n = len(machine)
            if QMessageBox.question(self._parent(), "Save this computer's keys to your account?",
                                    f"{n} key{'s' if n != 1 else ''} already configured on this computer (.env / .nim_keys) can be copied into your "
                                    "encrypted account, so they load whenever you sign in. The files are left untouched.") == QMessageBox.StandardButton.Yes:
                self.import_machine()
        self.api.get("/api/keys").ok(got)

    def import_machine(self) -> None:
        def done(r):
            n = r.get("imported", 0)
            self.toast.emit(f"{n} key{'s' if n != 1 else ''} saved to your account", "good")
            self.load()
        self.api.post("/api/keys/import", {}).ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    def sign_out(self) -> None:
        def done(_=None):
            self.api.remember_token(None)
            self.load()
            self.toast.emit("Signed out — keys saved to your account are no longer loaded", "good")
        self.api.post("/api/auth/logout", {}).ok(done).err(done)

    def change_password(self) -> None:
        dlg = QDialog(self._parent())
        dlg.setWindowTitle("Change password")
        cur, new = QLineEdit(), QLineEdit()
        for f in (cur, new):
            f.setEchoMode(QLineEdit.EchoMode.Password)
        err = label("", "NoticeCrit", wrap=True)
        err.hide()
        form = QFormLayout()
        form.addRow("Current password", cur)
        form.addRow("New password", new)
        bb = QDialogButtonBox(QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel)
        bb.rejected.connect(dlg.reject)

        def submit():
            self.api.post("/api/auth/password", {"current": cur.text(), "next": new.text()}).ok(
                lambda _: (dlg.accept(), self.toast.emit("Password changed", "good"))).err(lambda e: (err.setText(str(e)), err.show()))
        bb.accepted.connect(submit)
        dlg.setLayout(vbox(form, label("Your saved keys are re-encrypted with the new password. Other signed-in devices are signed out.", "Hint", wrap=True),
                           err, bb, spacing=12, margins=(20, 18, 20, 16)))
        dlg.exec()


class ProviderCard(Card):
    def __init__(self, view: "KeysView", p: dict, rows: list[dict]):
        super().__init__(padding=14, spacing=8)
        self.view, self.p = view, p
        t = theme.current()
        ready = sum(1 for r in rows if r.get("status") == "ready")
        dot = label()
        color = (t.good if ready else t.critical) if rows else t.text3
        dot.setPixmap(icon("key", color, 14).pixmap(14, 14))
        state = f"{ready}/{len(rows)} ready{' · rotating' if len(rows) > 1 else ''}" if rows else "no keys"
        get = button("Get a key", "ghost", "external", on=lambda: QDesktopServices.openUrl(QUrl(p["keyUrl"]))) if p.get("keyUrl") else None
        self.add(hbox(dot, label(p["name"], "H3"), label(state, "Muted"), "stretch", get, spacing=8))
        for r in rows:
            self.add(self._row(r))
        self.input = QLineEdit()
        self.input.setEchoMode(QLineEdit.EchoMode.Password)
        self.input.setPlaceholderText(f"Paste a {p['name']} key")
        self.input.returnPressed.connect(self._save)
        test = button("Test", "", None, "Check the key without spending quota", self._test)
        self.save_btn = button("Save to account" if view.auth.user else "Save", "primary", None, None, self._save)
        self.msg = label("", "Hint", wrap=True)
        self.add(hbox(self.input, test, self.save_btn, spacing=6))
        self.add(self.msg)
        self.lay.addStretch(1)          # cards in a row share a height; keep content at the top

    def _row(self, r: dict) -> QWidget:
        t = theme.current()
        masked = label(r.get("masked", ""), selectable=True)
        masked.setFont(theme.mono_font(12))
        if r.get("mine"):
            src = badge("account", "accent")
            src.setToolTip("Saved to your account (encrypted)")
        elif r.get("source") == "environment":
            src = badge("env")
            src.setToolTip("From the server's environment variables")
        elif r.get("source") == "key file":
            src = badge("this computer")
            src.setToolTip("From .env / .nim_keys on this computer")
        else:
            src = badge(r.get("source") or "auto")
        calls = r.get("calls") or 0
        meta = f"{fmt_int(calls)} call{'s' if calls != 1 else ''}{' · ' + fmt_num(r['tokensUsed']) + ' tokens' if r.get('tokensUsed') else ''}" if calls else r.get("label", "")
        hc = self.view.health.get(f"{self.p['id']}:{r['id']}")
        if hc and hc.get("status") == "error":
            st = badge("rejected", "crit")
            st.setToolTip(hc.get("message", ""))
        elif r.get("status") == "disabled":
            st = badge("disabled", "crit")
            st.setToolTip("The provider rejected this key (401/403)")
        elif r.get("status") == "cooldown":
            st = badge(f"cooling {r.get('cooldownSec', 0)}s", "warn")
            st.setToolTip("Rate limited — rotating to other keys")
        elif hc and hc.get("status") == "healthy":
            st = badge(f"ok · {hc.get('latencyMs')} ms", "good")
        else:
            st = badge("ready", "good")
        rm = button("", "ghost", "trash", "Remove key", lambda: self.view.remove(self.p, r))
        w = QWidget()
        w.setLayout(hbox(masked, src, label(meta, "Hint"), "stretch", st, rm, spacing=8))
        return w

    def _test(self) -> None:
        key = self.input.text().strip()
        if not key:
            self.input.setFocus()
            return
        self.msg.setText("Checking…")
        t = theme.current()

        def done(r):
            models = f"{fmt_int(r['models'])} models available · " if r.get("models") is not None else ""
            self.msg.setStyleSheet(f"color: {t.good};")
            self.msg.setText(f"Works — {models}{r.get('latencyMs')} ms")

        def failed(e):
            self.msg.setStyleSheet(f"color: {t.critical};")
            self.msg.setText(e.body.get("error") or str(e))
        self.view.api.post("/api/keys/test", {"provider": self.p["id"], "key": key}).ok(done).err(failed)

    def _save(self) -> None:
        key = self.input.text().strip()
        if not key:
            self.input.setFocus()
            return
        self.save_btn.setEnabled(False)

        def done(r):
            self.input.clear()
            where = "your account" if r.get("saved") == "account" else f"{r.get('envVar') or '.env'} on this computer"
            self.view.toast.emit(f"{self.p['name']} key saved to {where}", "good")
            self.view.keys_changed.emit()
            self.view.refresh()

        def failed(e):
            self.save_btn.setEnabled(True)
            self.msg.setStyleSheet(f"color: {theme.current().critical};")
            self.msg.setText(str(e))
        self.view.api.post("/api/keys", {"provider": self.p["id"], "key": key}).ok(done).err(failed)


class KeysView(QWidget):
    toast = Signal(str, str)
    keys_changed = Signal()
    open_claude = Signal()
    summary = Signal(int, int)       # ready, total

    def __init__(self, api, auth: Auth):
        super().__init__()
        self.api = api
        self.auth = auth
        self.doc: dict | None = None
        self.health: dict = {}
        self.check_btn = button("Check all keys", "", "shield", "Ask every provider whether its keys still work (free)", self.check_all)
        self.account_host = vbox()
        self.with_grid = QGridLayout()
        self.with_grid.setSpacing(12)
        self.more_title = label("More providers", "H3")
        self.without_grid = QGridLayout()
        self.without_grid.setSpacing(12)
        self.claude_host = vbox()
        body = QWidget()
        body.setLayout(vbox(hbox(label("API keys", "H1"), "stretch", self.check_btn), self.account_host, self.with_grid,
                            self.claude_host, self.more_title, self.without_grid, "stretch", spacing=14, margins=(24, 18, 24, 24)))
        body.setMaximumWidth(1180)
        outer = QWidget()
        outer.setLayout(hbox("stretch", body, "stretch", spacing=0))
        outer.layout().setStretch(1, 100)
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        scroll.setWidget(outer)
        self.setLayout(vbox(scroll))
        auth.changed.connect(lambda _d: self.refresh())

    def showEvent(self, e) -> None:
        super().showEvent(e)
        self.refresh()

    def refresh(self) -> None:
        def got(d):
            self.doc = d
            rows = [r for p, rs in (d.get("accounts") or {}).items() if p not in HIDDEN for r in rs]
            self.summary.emit(sum(1 for r in rows if r.get("status") == "ready"), len(rows))
            if self.isVisible():
                self.paint()
        self.api.get("/api/keys").ok(got).err(lambda e: self.toast.emit(str(e), "crit") if self.isVisible() else None)

    def paint(self) -> None:
        d = self.doc
        if not d:
            return
        clear(self.account_host)
        self.account_host.addWidget(self._account_card())
        providers = [p for p in d.get("providers", []) if p.get("pasteable")]
        accts = d.get("accounts") or {}
        with_keys = [p for p in providers if accts.get(p["id"])]
        without = [p for p in providers if not accts.get(p["id"])]
        cols = 2 if self.width() > 900 else 1
        for grid, items in ((self.with_grid, with_keys), (self.without_grid, without)):
            clear(grid)
            for i, p in enumerate(items):
                grid.addWidget(ProviderCard(self, p, accts.get(p["id"], [])), i // cols, i % cols)
        self.more_title.setText("More providers" if with_keys else "Add a provider")
        self.more_title.setVisible(bool(without))
        clear(self.claude_host)
        claude_rows = accts.get("claude") or []
        card = Card()
        n = len(claude_rows)
        text = (f"{n} Claude account{'s' if n != 1 else ''} — uses your Claude login, no API key needed. Add more accounts and switch between them in Claude Code."
                if n else "Install Claude Code and sign in once; it then works here with your own login.")
        ic = label()
        ic.setPixmap(icon("bot", theme.current().text2, 22).pixmap(22, 22))
        card.add(hbox(ic, vbox(label("Claude Code", "H3"), label(text, "Muted", wrap=True), spacing=2), "stretch",
                      button("Manage Claude accounts", on=self.open_claude.emit), spacing=12))
        self.claude_host.addWidget(card)

    def _account_card(self) -> QWidget:
        card = Card()
        u = self.auth.user
        d = self.doc or {}
        if u:
            machine = [r for p, rows in (d.get("accounts") or {}).items() if p not in HIDDEN for r in rows if not r.get("mine")]
            avatar = label(u["username"][:1].upper(), "Avatar")
            avatar.setAlignment(Qt.AlignmentFlag.AlignCenter)
            avatar.setFixedSize(34, 34)
            imp = (button(f"Copy {len(machine)} computer key{'s' if len(machine) != 1 else ''} to account", "", "lock", None, self.auth.import_machine)
                   if machine and d.get("canSaveToMachine") else None)
            card.add(hbox(avatar, vbox(label(f"Signed in as {u['username']}", "H3"),
                                       label("Keys you add are saved to your account, encrypted with your password, and load automatically whenever you sign in.", "Muted", wrap=True), spacing=2),
                          "stretch", imp, button("Change password", "ghost", None, None, self.auth.change_password),
                          button("Sign out", "ghost", "logout", None, self.auth.sign_out), spacing=12))
        else:
            ic = label()
            ic.setPixmap(icon("lock", theme.current().text2, 22).pixmap(22, 22))
            create = button("Create account", "primary", None, None, self.auth.create_account) if self.auth.status.get("canRegister") else None
            card.add(hbox(ic, vbox(label("Keep your keys with your account", "H3"),
                                   label("Sign in and every key you add is saved to your account (encrypted) and loaded whenever you sign in. "
                                         "Without an account, keys are saved to this computer's .env file.", "Muted", wrap=True), spacing=2),
                          "stretch", create, button("Sign in", "", "user", None, self.auth.sign_in), spacing=12))
        return card

    def remove(self, p: dict, r: dict) -> None:
        where = "your account" if r.get("mine") else "this computer's key file" if r.get("source") == "key file" else "this session (it is set in the environment)"
        if QMessageBox.question(self, "Remove key?", f"{p['name']} key {r.get('masked')} will be removed from {where}.") != QMessageBox.StandardButton.Yes:
            return

        def done(d):
            self.toast.emit(d.get("note") or "Key removed", "good")
            self.keys_changed.emit()
            self.refresh()
        self.api.delete(f"/api/keys/{p['id']}/{r['id']}").ok(done).err(lambda e: self.toast.emit(str(e), "crit"))

    def check_all(self) -> None:
        self.check_btn.setEnabled(False)
        self.check_btn.setText("Checking…")

        def done(d):
            self.health = {f"{k['provider']}:{k['id']}": k for k in d.get("keys", [])}
            bad = [k for k in d.get("keys", []) if k.get("status") == "error" and k.get("provider") != "ollama"]
            n = len(d.get("keys", []))
            self.toast.emit(f"{len(bad)} key{'s' if len(bad) != 1 else ''} rejected by the provider" if bad else f"All {n} keys answered", "warn" if bad else "good")
            reset()
            self.refresh()

        def reset(*_):
            self.check_btn.setEnabled(True)
            self.check_btn.setText("Check all keys")
        self.api.get("/api/keys/health", timeout_ms=60000).ok(done).err(lambda e: (reset(), self.toast.emit(str(e), "crit")))
