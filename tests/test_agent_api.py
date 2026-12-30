import hashlib
import http.client
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import server


class PersonalAPI(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(server, "DATA", Path(directory)))
        self.enterContext(patch.object(server.Handler, "sso_only", True))
        server.initialize()
        server.save_user("owner", "test-password")
        with server.database() as db:
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (hashlib.sha256(b"sso.test").hexdigest(), "owner", time.time() + 60))
        httpd = self.enterContext(server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler))
        self.port = httpd.server_port
        worker = threading.Thread(target=httpd.serve_forever)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(httpd.shutdown)
        self.board = self.call("POST", "/api/boards", {"title": "Work"}, 201)["id"]
        self.token = self.issue(["read", "write", "delete"])

    def issue(self, scopes):
        return self.call("POST", "/api/tokens", {"label": "bot", "days": 1, "scopes": scopes}, 201)["token"]

    def call(self, method, path, body=None, status=200, session=None):
        headers = {"Content-Type": "application/json"}
        if session is None:
            session = not path.startswith("/api/v1/")
        if session:
            headers.update(Cookie="board_session=" + getattr(self, "cookie", "sso.test"), Origin=f"http://127.0.0.1:{self.port}")
        else:
            headers["Authorization"] = "Bearer " + self.token
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            conn.request(method, path, json.dumps(body) if body is not None else None, headers)
            response = conn.getresponse()
            result = json.loads(response.read())
            self.assertEqual(response.status, status, path)
            return result
        finally:
            conn.close()

    def test_crud(self):
        base = "/api/v1/cards"
        board = "/api/v1/boards/" + self.board
        self.assertEqual(self.call("GET", "/api/v1/boards")[0]["id"], self.board)
        body = {"board": self.board, "column": "todo", "title": "Task", "due": "2027-01-02", "assignees": ["owner"]}
        self.call("POST", base, dict(body, due="2027-02-29"), 400)
        self.call("POST", base, dict(body, assignees=["stranger"]), 400)
        card = self.call("POST", base, body, 201)
        url = base + "/" + card["id"] + "?board=" + self.board
        self.assertEqual(self.call("GET", base + "?assignee=owner&done=false&dueTo=2027-01-02"), [card])
        self.assertEqual(self.call("GET", base + "?dueFrom=2027-01-03"), [])
        self.call("DELETE", url, status=409)
        self.call("PATCH", url, {"column": "bad"}, 400)
        full = self.token
        self.token = self.issue(["write"])
        self.call("GET", base, status=403)
        self.assertEqual(self.call("PATCH", url, {"title": "Changed"}), {"id": card["id"], "board": self.board})
        self.call("DELETE", url, status=403)
        self.token = full
        self.assertTrue(self.call("PATCH", url, {"column": "__completed__"})["done"])
        self.call("DELETE", url)
        self.assertEqual(self.call("GET", board)["revision"], 5)
        self.assertEqual(self.call("GET", base), [])

    def test_comments(self):
        body = {"board": self.board, "column": "todo", "title": "Task"}
        card = self.call("POST", "/api/v1/cards", body, 201)["id"]
        url = f"/api/v1/comments?board={self.board}&card={card}"
        web = url.replace("/v1/", "/")
        self.call("POST", url, {"text": " "}, 400)
        self.call("POST", url, {"text": "hi", "author": "other"}, 400)
        self.call("POST", web, {"text": "First"}, 201)
        ident = self.call("POST", url, {"text": "A\n B"}, 201)["id"]
        def counts():
            return self.call("GET", "/api/boards?active=" + self.board)["board"]["commentCounts"]

        self.assertEqual(counts(), {card: 2})
        first, second = self.call("GET", web)
        self.assertEqual((first["text"], second["text"], second["author"]), ("First", "A\n B", "owner"))
        self.assertIsNone(second["edited"])
        self.assertTrue(second["created"])
        item = url + "&id=" + ident
        self.call("PATCH", web + "&id=" + ident, {"text": "Updated"})
        updated = self.call("GET", url)[1]
        self.assertEqual(updated["text"], "Updated")
        self.assertTrue(updated["edited"])
        self.token = self.issue(["read"])
        readonly = self.call("GET", url)[1]
        self.assertFalse(readonly["canEdit"] or readonly["canDelete"])
        self.call("POST", url, {"text": "x"}, 403)
        self.call("DELETE", item, status=403)
        self.token = self.issue(["read", "write", "delete"])
        with server.database() as db:
            db.execute("UPDATE boards SET owner='other'")
            db.execute("INSERT INTO members VALUES (?, 'owner','viewer')", (self.board,))
        self.assertEqual(counts(), {card: 2})
        self.assertFalse(self.call("GET", web)[1]["canEdit"])
        with server.database() as db:
            db.execute("UPDATE comments SET text=? WHERE id=?", ("@owner, @unknown mail@other", ident))
        highlighted = self.call("GET", web + "&highlight=1")
        self.assertEqual(highlighted["mentions"], ["owner"])
        self.assertEqual(highlighted["comments"], self.call("GET", web))
        self.call("POST", web, {"text": "no"}, 403)
        self.call("DELETE", item, status=403)
        with server.database() as db:
            db.execute("UPDATE members SET role='editor'")
            db.execute("UPDATE comments SET account='different' WHERE id=?", (ident,))
        self.call("PATCH", item, {"text": "no"}, 403)
        self.call("DELETE", item, status=403)
        with server.database() as db:
            db.execute("UPDATE members SET role='former'")
        self.call("GET", web, status=404)
        with server.database() as db:
            db.execute("UPDATE boards SET owner='owner'")
        self.call("PATCH", item, {"text": "no"}, 403)
        self.call("DELETE", item)
        self.assertEqual(counts(), {card: 1})
        self.call("DELETE", item, status=404)
        target = f"/api/v1/cards/{card}?board={self.board}"
        self.call("PATCH", target, {"column": "__completed__"})
        self.call("DELETE", target)
        with server.database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM comments").fetchone()[0], 0)

    def test_notifications(self):
        server.save_user("reader", "test-password")
        other = self.call("POST", "/api/boards", {"title": "Second"}, 201)["id"]
        with server.database() as db:
            db.executemany("INSERT INTO members VALUES (?, 'reader','viewer')", [(self.board,), (other,)])
            db.execute("INSERT INTO sessions VALUES (?,?,?)",
                       (hashlib.sha256(b"sso.reader").hexdigest(), "reader", time.time() + 60))
        inbox = "/api/v1/notifications"
        owner = self.token
        self.cookie = "sso.reader"
        reader_token = self.issue(["read", "write"])
        self.cookie = "sso.test"
        task = {"board": self.board, "column": "todo", "title": "Demo", "assignees": ["reader", "owner"]}
        card = self.call("POST", "/api/v1/cards", task, 201)["id"]
        url = f"/api/v1/cards/{card}?board={self.board}"
        comments = f"/api/v1/comments?board={self.board}&card={card}"
        watch = comments.replace("comments", "watch")
        self.assertEqual(self.call("GET", inbox)["unread"], 0)
        self.token = reader_token
        assigned = self.call("GET", inbox)["items"][0]
        self.assertEqual((assigned["kind"], assigned["actor"]), ("assigned", "owner"))
        self.assertTrue(self.call("POST", watch, {"watching": True})["watching"])
        self.token = owner
        self.call("POST", inbox, {"id": assigned["id"]})
        self.call("PATCH", url, {"description": "Hello"})
        self.call("PATCH", url, {"description": "Hello @reader!"})
        self.call("PATCH", url, {"description": "Hello @reader! Again"})
        self.call("PATCH", url, {"column": "__completed__"})
        ident = self.call("POST", comments, {"text": "Hi @reader"}, 201)["id"]
        self.call("PATCH", comments + "&id=" + ident, {"text": "Hi @reader!"})
        self.call("PATCH", url, {"assignees": []})
        self.call("POST", comments, {"text": "Watch only"}, 201)
        self.call("POST", "/api/v1/cards", dict(task, board=other, assignees=[], description="@reader"), 201)
        self.token = reader_token
        data = self.call("GET", inbox)
        self.assertEqual(data["unread"], 6)
        self.assertEqual([x["kind"] for x in data["items"]],
                         ["descriptionMention", "comment", "commentMention", "status", "descriptionMention", "assigned"])
        self.assertEqual(data["items"][0]["boardTitle"], "Second")
        self.assertEqual(self.call("POST", inbox, {"id": assigned["id"]})["unread"], 5)
        self.cookie = "sso.reader"
        self.assertEqual(self.call("GET", "/api/boards?active=" + self.board)["inbox"]["unread"], 5)
        self.assertEqual(self.call("POST", "/api/notifications", {"through": data["latest"]})["unread"], 0)
        dismiss = f"/api/notifications?id={assigned['id']}"
        self.call("DELETE", f"{inbox}?id={assigned['id']}", status=403)
        self.cookie = "sso.test"
        self.call("DELETE", dismiss)
        self.cookie = "sso.reader"
        self.assertIn(assigned["id"], [item["id"] for item in self.call("GET", "/api/notifications")["items"]])
        for _ in range(2):
            self.assertEqual(self.call("DELETE", dismiss)["unread"], 0)
        self.assertNotIn(assigned["id"], [item["id"] for item in self.call("GET", "/api/notifications")["items"]])
        self.assertFalse(self.call("POST", watch, {"watching": False})["watching"])
        self.cookie = "sso.test"
        snapshot = self.call("GET", "/api/boards/" + self.board)
        content = snapshot["content"]
        content["cards"][0]["description"] = "reader@example.org"
        self.call("PUT", "/api/boards/" + self.board, {"content": content, "revision": snapshot["revision"]})
        self.assertEqual(self.call("GET", inbox)["unread"], 0)
        content["cards"][0]["description"] = "@reader"
        self.call("PUT", "/api/boards/" + self.board, {"content": content, "revision": snapshot["revision"] + 1})
        self.assertEqual(self.call("GET", inbox)["unread"], 1)
        self.call("POST", "/api/boards/" + self.board, {"name": "reader", "role": "none"})
        self.call("GET", watch, status=404)
        self.assertEqual(len(self.call("GET", inbox)["items"]), 1)
        self.call("DELETE", "/api/boards/" + other, {})
        self.assertEqual(self.call("GET", inbox)["items"], [])

    def test_lane_names(self):
        url = "/api/boards/" + self.board
        snapshot = self.call("GET", url)
        content = snapshot["content"]
        self.assertTrue(content["lanes"][0]["title"].strip())
        content["lanes"].append({"id": "new", "title": "   "})
        draft = {"revision": snapshot["revision"], "content": content}
        self.call("PUT", url, draft, status=400)
        content["lanes"][1]["title"] = "Second"
        draft["revision"] = self.call("PUT", url, draft)["revision"]
        content["lanes"][0]["title"] = ""
        self.call("PUT", url, draft, status=400)
        with server.database() as db:
            db.execute("UPDATE boards SET content=? WHERE id=?", (json.dumps(content), self.board))
        content["title"] = "Edited legacy board"
        self.call("PUT", url, draft)

    def test_access(self):
        base = "/api/v1/boards"
        self.call("GET", base, status=401, session=True)
        self.call("GET", "/api/tokens", status=401, session=False)
        self.call("POST", "/api/tokens", {"days": 0, "label": "x", "scopes": ["read"]}, 400)
        self.token = self.issue(["read"])
        self.call("POST", "/api/v1/cards", {}, 403)
        self.call("GET", base)
        tokens = self.call("GET", "/api/tokens")
        self.assertTrue(tokens[0]["used"])
        self.assertNotIn(self.token, json.dumps(tokens))
        self.call("DELETE", "/api/tokens/" + tokens[0]["id"])
        self.call("GET", base, status=401)
        self.token = self.issue(["write", "read"])
        with server.database() as db:
            db.execute("UPDATE boards SET owner='other'")
            db.execute("INSERT INTO members VALUES (?, 'owner','viewer')", (self.board,))
        body = {"board": self.board, "column": "todo", "title": "test"}
        self.call("POST", "/api/v1/cards", body, 403)
        with server.database() as db:
            db.execute("UPDATE members SET role='editor'")
        self.call("POST", "/api/v1/cards", body, 201)
        with server.database() as db:
            db.execute("UPDATE members SET role='former'")
        self.assertEqual(self.call("GET", base), [])
        self.call("GET", base + "/" + self.board, status=404)
        with server.database() as db:
            db.execute("UPDATE api_tokens SET expires=0")
        self.call("GET", base, status=401)
