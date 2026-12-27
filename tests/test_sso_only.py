import hashlib
import http.client
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import server


ISSUER = "https://auth.endls.ru/realms/endls"


class TestOIDC:
    issuer = ISSUER
    callback = "http://localhost/sso/callback"

    def begin(self, *, intent="login", login_hint=None, force_login=False, context=None):
        self.intent = intent
        self.context = context
        self.login_hint = login_hint
        self.force_login = force_login
        return "http://localhost:18800/login", "test-browser"

    def attempt_cookie(self, browser):
        return f"board_sso={browser}; Path=/sso"

    def finish(self, state, browser, code, *, include_intent):
        subject, login = code.split(":", 1)
        return (ISSUER, subject), self.intent, login, getattr(self, "context", None)


class SSOOnlyTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(dir=Path.cwd()))
        oidc = TestOIDC()
        oidc.intent = "login"
        self.enterContext(patch.object(server, "DATA", Path(directory)))
        self.enterContext(patch.object(server.Handler, "sso", oidc))
        self.enterContext(patch.object(server.Handler, "sso_only", True))
        server.initialize()
        server.save_user("owner", "old-local-password")
        with server.database() as db:
            self.owner = db.execute("SELECT account_id FROM users WHERE name='owner'").fetchone()[0]
            db.execute("INSERT INTO oidc_accounts VALUES (?,?,?)", (ISSUER, "linked-owner", self.owner))
            db.execute("INSERT INTO boards VALUES (?,?,?,?)", ("private", "owner", 1, '{"title":"Private"}'))
            db.execute("INSERT INTO sessions VALUES (?,?,?)", (
                hashlib.sha256(b"old").hexdigest(), "owner", time.time() + 60,
            ))
        self.httpd = self.enterContext(server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler))
        worker = threading.Thread(target=self.httpd.serve_forever)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.httpd.shutdown)

    def request(self, path, *, method="GET", body=None, cookie=None, form=False):
        port = self.httpd.server_address[1]
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        headers = {"Origin": f"http://127.0.0.1:{port}"}
        if cookie:
            headers["Cookie"] = cookie
        if body is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
            if not form:
                body = json.dumps(body)
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def callback(self, code):
        return self.request("/sso/callback?state=test&code=" + code, cookie="board_sso=test-browser")

    def sign_in(self, code):
        status, headers, _ = self.callback(code)
        self.assertEqual((status, headers["Location"]), (303, "/"))
        return headers["Set-Cookie"].split(";", 1)[0]

    def boards(self, cookie):
        status, _, body = self.request("/api/boards", cookie=cookie)
        self.assertEqual(status, 200)
        return json.loads(body)

    def test_password_login_and_old_sessions_are_rejected(self):
        credentials = {"name": "owner", "password": "old-local-password"}
        self.assertEqual(self.request("/api/login", method="POST", body=credentials)[0], 403)
        self.assertEqual(self.request("/api/sso/link", method="POST", body=credentials)[0], 403)
        for token in ("old", "sso.old"):
            self.assertEqual(self.request("/api/boards", cookie="board_session=" + token)[0], 401)
        with patch.object(server.Handler, "sso_only", False):
            self.assertEqual(self.request("/api/login", method="POST", body=credentials)[0], 200)

    def test_new_identity_cannot_take_over_linked_account(self):
        owner = self.boards(self.sign_in("linked-owner:owner"))
        self.assertTrue(owner["admin"])
        self.assertEqual(owner["accountId"], self.owner)
        self.assertEqual(owner["boards"][0]["id"], "private")
        newcomer_cookie = self.sign_in("new-subject:owner")
        newcomer = self.boards(newcomer_cookie)
        self.assertTrue(newcomer["name"].startswith("owner-"))
        self.assertFalse(newcomer["admin"])
        self.assertEqual(newcomer["boards"], [])
        self.assertEqual(self.request("/api/boards/private", cookie=newcomer_cookie)[0], 404)
        self.assertEqual(self.request("/api/admin/users", cookie=newcomer_cookie)[0], 403)
        self.assertEqual(self.boards(self.sign_in("new-subject:renamed"))["accountId"], newcomer["accountId"])
        with server.database() as db:
            db.execute("UPDATE users SET active=0 WHERE account_id=?", (newcomer["accountId"],))
        self.assertEqual(self.callback("new-subject:renamed")[1]["Location"], "/?sso=unavailable")

    def test_android_first_login_and_single_use_ticket(self):
        verifier = "x" * 43
        challenge = hashlib.sha256(verifier.encode()).hexdigest()
        path = "/sso/android/start?challenge=" + challenge
        picker = self.request(path)[1]["Location"]
        self.assertEqual(parse_qs(urlsplit(picker).query)["android"], [challenge])
        self.assertEqual(self.request(path + "&flow=" + "a" * 32)[0], 303)
        status, headers, _ = self.callback("mobile-subject:mobile")
        self.assertEqual(status, 303)
        result = urlsplit(headers["Location"])
        self.assertEqual(result.path, "/sign-in/")
        ticket = parse_qs(result.fragment)["ticket"][0]
        params = dict(method="POST", body=f"ticket={ticket}&verifier={verifier}", form=True)
        status, headers, _ = self.request("/sso/android/exchange", **params)
        self.assertEqual((status, headers["Location"]), (303, "/?sso=android"))
        cookie = headers["Set-Cookie"].split(";", 1)[0]
        self.assertEqual(self.boards(cookie)["name"], "mobile")
        self.assertEqual(self.request("/sso/android/exchange", **params)[1]["Location"], "/?sso=unavailable")

    def test_explicit_choice_switches_away_from_a_different_endls_session(self):
        flow = "a" * 32
        picker = "https://auth.endls.ru/sign-in/?app=board"
        self.assertEqual(self.request("/sso/login")[1]["Location"], picker)
        self.request(f"/sso/login?flow={flow}&account=second")
        self.assertEqual(server.Handler.sso.login_hint, "second")
        self.assertFalse(server.Handler.sso.force_login)
        _, headers, _ = self.callback("linked-owner:owner")
        self.assertNotIn("board_session", headers["Set-Cookie"])
        self.assertTrue(server.Handler.sso.force_login)
        self.assertEqual(server.Handler.sso.login_hint, "second")
        _, headers, _ = self.callback("new-subject:second")
        self.assertEqual(headers["Location"], f"{picker}#flow={flow}&account=second")
        self.assertEqual(self.boards(headers["Set-Cookie"].split(";", 1)[0])["name"], "second")
