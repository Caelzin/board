import http.client
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

from deploy import oidc
with patch.dict(sys.modules, {"oidc": oidc}):
    from files import service as app


class StorageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.enterContext(patch.object(app, "DB", root / "files.db"))
        self.enterContext(patch.object(app, "BOARDS", str(root / "board.db")))
        app.initialize()
        self.db = sqlite3.connect(app.BOARDS, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE sessions(token,name,expires);
            CREATE TABLE users(name,account_id,active);
            CREATE TABLE oidc_accounts(account_id,issuer,subject);
            CREATE TABLE boards(id,owner,content);
            CREATE TABLE members(board,name,role);
            INSERT INTO boards VALUES('b','a','{"cards":[{"id":"c"},{"id":"other"}]}');
            INSERT INTO members VALUES('b','v','viewer');
        """)
        self.storage_db = sqlite3.connect(app.DB, isolation_level=None)
        self.addCleanup(self.storage_db.close)
        for name in "avx":
            self.storage_db.execute("INSERT INTO sessions VALUES(?,?,?,9999999999)", (app.digest(name), name, name))
            self.db.execute("INSERT INTO users VALUES(?,?,1)", (name, name))
            self.db.execute("INSERT INTO oidc_accounts VALUES(?,?,?)", (name, app.ISSUER, name))
            self.db.execute("INSERT INTO sessions VALUES(?,?,9999999999)", (app.digest("sso."+name), name))
        self.server = app.ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def call(self, who, query="", method="GET", body=None, code=200, card=None, origin=None):
        host = "board.endls.ru" if card else "files.endls.ru"
        cookie = "board_session=sso." if card else "__Host-files="
        if card:
            query += "&board=b&card=" + card
        conn = http.client.HTTPConnection(*self.server.server_address)
        conn.request(method, "/api/storage/?" + query, body, {
            "Host": host, "Origin": origin or "https://" + host, "Cookie": cookie + who})
        response = conn.getresponse()
        data = response.read()
        conn.close()
        self.assertEqual(response.status, code, data)
        return json.loads(data) if data.startswith(b"{") else data

    def test_isolation(self):
        self.call("a", "name=test", "POST", b"secret", 403, origin="https://other.invalid")
        key = self.call("a", "name=test", "POST", b"secret", 201)["id"]
        self.call("x", "id="+key, code=404)
        self.call("v", "source="+key, "POST", card="c", code=403)
        self.call("x", card="c", code=403)
        for _ in range(2):
            original = self.call("a", "source="+key, "POST", card="c")["id"]
        self.assertEqual(original, key)
        self.assertEqual(len(self.call("v", card="c")["files"]), 1)
        self.call("a", "id="+key, "DELETE", code=409)
        self.assertEqual(self.call("v", "id="+key, card="c"), b"secret")
        self.call("v", "id="+key, card="other", code=404)
        self.call("v", "id="+key, "DELETE", card="c", code=403)
        self.db.execute("UPDATE members SET role='former'")
        self.call("v", "id="+key, card="c", code=403)
        self.call("a", "id="+key, "DELETE", card="c")
        self.assertEqual(self.call("a", card="c")["files"], [])
        self.assertEqual(self.call("a", "id="+key), b"secret")

    def test_usage_and_grace_period(self):
        image = b"\x89PNG\r\n\x1a\n" + b"example"
        key = self.call("a", "name=photo", "POST", image, 201)["id"]
        legacy = self.call("a", "name=legacy", "POST", b"legacy", 201)["id"]
        self.storage_db.execute("DELETE FROM managed_files WHERE file=?", (legacy,))
        link = urlencode({"source": app.HOME + "/api/storage/?id=" + key})
        foreign = urlencode({"source": "https://example.test/api/storage/?id=" + key})
        self.call("a", foreign, "POST", card="c", code=400)
        app.sweep(100)
        self.call("a", link, "POST", card="c")
        self.call("a", link, "POST", card="other")
        self.assertEqual(self.call("v", card="c")["files"][0]["image"], "image/png")
        self.assertEqual(self.call("v", "id="+key+"&inline=1", card="c"), image)
        self.assertEqual(next(row["usages"] for row in self.call("a")["files"] if row["id"] == key),
                         [{"board": "b", "card": "c"}, {"board": "b", "card": "other"}])
        self.call("a", "id="+key, "DELETE", card="c")
        app.sweep(app.RETENTION + 100)
        self.assertEqual(self.call("a", "id="+key), image)
        self.db.execute('UPDATE boards SET content=\'{"cards":[{"id":"c"}]}\'')
        detached = app.RETENTION + 101
        app.sweep(detached)
        self.assertEqual(next(row["usages"] for row in self.call("a")["files"] if row["id"] == key), [])
        app.sweep(detached + app.RETENTION - 1)
        self.assertEqual(self.call("a", "id="+key), image)
        self.call("a", link, "POST", card="c")
        app.sweep(detached + app.RETENTION)
        self.assertEqual(self.call("a", "id="+key), image)
        self.call("a", "id="+key, "DELETE", card="c")
        app.sweep(detached + app.RETENTION)
        app.sweep(detached + app.RETENTION * 2)
        self.call("a", "id="+key, code=404)
        self.assertEqual(self.call("a", "id="+legacy), b"legacy")
