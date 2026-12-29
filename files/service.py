import hashlib
import json
import logging
import re
import secrets
import sqlite3
import sys
import time
from contextlib import closing
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, quote, urlsplit

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, "D:/endls-sso/board-libs")
from oidc import OIDC, OIDC_ERRORS

ISSUER = "https://auth.endls.ru/realms/endls"
HOME = "https://files.endls.ru"
BOARD = "https://board.endls.ru"
BOARDS = "file:D:/board/data/board.sqlite3?mode=ro"
LIMIT = 50 * 1024**2
RETENTION = 24 * 60 * 60
DB = ROOT / "files.sqlite3"


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def initialize():
    with closing(sqlite3.connect(DB)) as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS sessions(token PRIMARY KEY, subject, login, expires);
            CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, owner TEXT, scope TEXT,
                name TEXT, folder TEXT, created INTEGER, data BLOB);
            CREATE INDEX IF NOT EXISTS by_scope ON files(scope);
            CREATE TABLE IF NOT EXISTS usages(
                file TEXT REFERENCES files(id) ON DELETE CASCADE,
                board TEXT, card TEXT, PRIMARY KEY(file,board,card)
            );
            CREATE INDEX IF NOT EXISTS usages_by_card ON usages(board,card);
            CREATE TABLE IF NOT EXISTS unused(
                file TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE, since INTEGER
            );
            CREATE TABLE IF NOT EXISTS managed_files(
                file TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE
            );
            CREATE TRIGGER IF NOT EXISTS manage_upload AFTER INSERT ON files
            WHEN NEW.scope LIKE 'user:%'
            BEGIN INSERT INTO managed_files VALUES(NEW.id); END;
            CREATE TRIGGER IF NOT EXISTS manage_usage AFTER INSERT ON usages
            BEGIN INSERT OR IGNORE INTO managed_files VALUES(NEW.file); END;
            CREATE TRIGGER IF NOT EXISTS used_again AFTER INSERT ON usages
            BEGIN DELETE FROM unused WHERE file=NEW.file; END;
            CREATE TRIGGER IF NOT EXISTS quota BEFORE INSERT ON files
            WHEN NOT EXISTS(SELECT 1 FROM files WHERE id=NEW.id)
            AND (SELECT coalesce(sum(length(data)),0) FROM files WHERE owner=NEW.owner)
                + length(NEW.data) > 5368709120
            BEGIN SELECT RAISE(ABORT,'quota'); END;
        """)


def sweep(now):
    with closing(sqlite3.connect(DB, timeout=10)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA secure_delete=ON")
        db.execute("BEGIN IMMEDIATE")
        with closing(sqlite3.connect(BOARDS, uri=True)) as boards:
            live = {board: {card["id"] for card in json.loads(content)["cards"]}
                    for board, content in boards.execute("SELECT id,content FROM boards")}
        stale = [(board, card) for board, card in db.execute("SELECT DISTINCT board,card FROM usages")
                 if card not in live.get(board, ())]
        db.executemany("DELETE FROM usages WHERE board=? AND card=?", stale)
        db.execute("""INSERT OR IGNORE INTO unused
            SELECT file,? FROM managed_files AS managed
            WHERE NOT EXISTS(SELECT 1 FROM usages WHERE file=managed.file)""", (now,))
        db.execute("""DELETE FROM files WHERE id IN (SELECT file FROM unused WHERE since<=?)
            AND NOT EXISTS(SELECT 1 FROM usages WHERE file=id)""", (now - RETENTION,))


def maintain_files():
    while True:
        try:
            sweep(int(time.time()))
        except (sqlite3.Error, ValueError, KeyError, TypeError):
            logging.exception("Could not reconcile file usages")
        time.sleep(3600)


def image_type(data):
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    if data[4:12] in (b"ftypavif", b"ftypavis"):
        return "image/avif"
    return None


def source_id(source):
    if source.startswith(HOME + "/api/storage/?"):
        source = parse_qs(urlsplit(source).query).get("id", [""])[0]
    if not re.fullmatch(r"[a-f0-9]{32}", source):
        raise ValueError()
    return source


def board_user(token, board, card):
    if not token.startswith("sso."):
        return None
    with closing(sqlite3.connect(BOARDS, uri=True)) as db:
        row = db.execute("""
            SELECT o.subject,u.name,CASE WHEN b.owner=u.name THEN 'owner' ELSE m.role END,b.content
            FROM sessions s JOIN users u ON u.name=s.name
            JOIN oidc_accounts o ON o.account_id=u.account_id AND o.issuer=?
            JOIN boards b ON b.id=?
            LEFT JOIN members m ON m.board=b.id AND m.name=u.name
            WHERE s.token=? AND s.expires>? AND u.active=1
        """, (ISSUER, board, digest(token), time.time())).fetchone()
        if row and row[2] in ("owner", "editor", "viewer") and any(
                item["id"] == card for item in json.loads(row[3])["cards"]):
            return row[:3]


def visible_board_names(subject):
    with closing(sqlite3.connect(BOARDS, uri=True)) as db:
        rows = db.execute("""SELECT b.id,b.content FROM boards b
            JOIN users u ON u.active=1
            JOIN oidc_accounts o ON o.account_id=u.account_id AND o.issuer=? AND o.subject=?
            WHERE b.owner=u.name OR EXISTS(
                SELECT 1 FROM members m WHERE m.board=b.id AND m.name=u.name
                AND m.role IN ('editor','viewer'))""", (ISSUER, subject))
        return {key: json.loads(content) for key, content in rows}


def label(value):
    value = value.strip()
    if not 1 <= len(value) <= 180 or re.search(r'[/\\\x00-\x1f\x7f]', value) or value in (".", ".."):
        raise ValueError()
    return value


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # OAuth codes must stay out of logs.

    def send(self, status, result, mime="application/json", **headers):
        if not isinstance(result, bytes):
            result = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(result)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
        for key, value in headers.items():
            self.send_header(key.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(result)

    def cookie(self, name):
        value = SimpleCookie(self.headers.get("Cookie", "")).get(name)
        return value.value if value else ""

    def do_GET(self):
        try:
            with closing(sqlite3.connect(DB, timeout=10, isolation_level=None)) as db:
                db.execute("PRAGMA foreign_keys=ON")
                self.route(db)
        except OIDC_ERRORS:
            if self.path.startswith("/sso/"):
                return self.send(400, '<a href="/sso/login">Повторить вход</a>'.encode(), "text/html;charset=utf-8")
            self.send(400, {"error": "Проверьте имя и параметры файла"})
        except sqlite3.IntegrityError:
            self.send(409, {"error": "Лимит 5 ГБ"})
        except sqlite3.Error:
            self.send(503, {"error": "Хранилище недоступно. Повторите позже"})

    do_POST = do_DELETE = do_GET

    def route(self, db):
        url = urlsplit(self.path)
        path = url.path
        params = parse_qs(url.query)
        def arg(key):
            return params.get(key, [""])[0]
        origin = "https://" + self.headers.get("Host", "")
        write = self.command != "GET"
        if write and self.headers.get("Origin") != origin:
            return self.send(403, {})
        now = int(time.time())
        if origin == HOME:
            if not write and path in ("/app.js", "/style.css"):
                return self.send(200, (ROOT / path[1:]).read_bytes(),
                                 "text/javascript" if path.endswith("js") else "text/css")
            if not write and path == "/sso/login":
                location, browser = self.server.oidc.begin()
                return self.send(302, {}, Location=location, Set_Cookie=self.server.oidc.attempt_cookie(browser))
            if not write and path == "/sso/callback":
                (_, sub), _, login, _ = self.server.oidc.finish(
                    arg("state"), self.cookie("board_sso"), arg("code"), include_intent=True)
                token = secrets.token_urlsafe(32)
                db.execute("DELETE FROM sessions WHERE expires<=? OR token=?", (now, digest(self.cookie("__Host-files"))))
                db.execute("INSERT INTO sessions VALUES(?,?,?,?)", (digest(token), sub, login, now+2592000))
                return self.send(302, {}, Location="/", Set_Cookie=f"__Host-files={token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000")
            sid = digest(self.cookie("__Host-files"))
            user = db.execute("SELECT subject,login FROM sessions WHERE token=? AND expires>?", (sid, now)).fetchone()
            if not user:
                if path == "/":
                    return self.send(302, {}, Location="/sso/login")
                return self.send(401, {"error": "Войдите снова"})
            sub, login = user
            if path == "/" and not write:
                return self.send(200, (ROOT / "index.html").read_bytes(), "text/html;charset=utf-8")
            if path == "/logout" and self.command == "POST":
                db.execute("DELETE FROM sessions WHERE token=?", (sid,))
                return self.send(200, {})
            scope = "user:" + sub
        elif origin == BOARD:
            board, card = arg("board"), arg("card")
            user = board_user(self.cookie("board_session"), board, card)
            if not user or (write and user[2] == "viewer"):
                return self.send(403, {"error": "Нет доступа к карточке"})
            sub, login, role = user
            scope = json.dumps([board, card])
            if arg("personal"):
                if role == "viewer" or (write and (
                        self.command != "POST" or arg("id") or arg("source"))):
                    return self.send(403, {"error": "Нет доступа"})
                scope = "user:" + sub
        else:
            return self.send(404, {})
        if path != "/api/storage/":
            return self.send(404, {})
        ident = arg("id")
        card_scope = origin == BOARD and not arg("personal")
        visible = "scope=?"
        visibility = (scope,)
        if card_scope:
            visible += " OR id IN (SELECT file FROM usages WHERE board=? AND card=?)"
            visibility += (board, card)
        if not write and not ident:
            rows = db.execute(f"""SELECT id,name,folder,length(data),created,substr(data,1,16)
                FROM files WHERE {visible} ORDER BY created DESC""", visibility)
            files = [dict(id=key, name=name, folder="" if card_scope else folder, size=size,
                          created=created, image=image_type(header))
                     for key,name,folder,size,created,header in rows]
            if origin == HOME:
                used = {}
                for key,b,c in db.execute("""SELECT u.file,u.board,u.card FROM usages u
                    JOIN files f ON f.id=u.file WHERE f.scope=? ORDER BY u.board,u.card""", (scope,)):
                    used.setdefault(key, []).append(dict(board=b, card=c))
                try:
                    names = visible_board_names(sub) if used else {}
                except sqlite3.Error:
                    names = {}
                managed = {key for key, in db.execute("""SELECT m.file FROM managed_files m
                    JOIN files f ON f.id=m.file WHERE f.scope=?""", (scope,))}
                for file in files:
                    file["managed"] = file["id"] in managed
                    file["usages"] = used.get(file["id"], [])
                    for usage in file["usages"]:
                        content = names.get(usage["board"], {})
                        card_info = next((item for item in content.get("cards", [])
                                          if item["id"] == usage["card"]), {})
                        if card_info.get("title"):
                            usage.update(boardTitle=content.get("title", ""), cardTitle=card_info["title"])
            return self.send(200, {"login": login, "files": files})
        if not write:
            row = db.execute(f"SELECT name,data FROM files WHERE ({visible}) AND id=?",
                             (*visibility, ident)).fetchone()
            if row:
                mime = image_type(row[1][:16]) if card_scope and arg("inline") == "1" else None
                disposition = "inline" if mime else "attachment"
                return self.send(200, row[1], mime or "application/octet-stream",
                                 Content_Disposition=disposition+"; filename*=UTF-8''" + quote(row[0], safe=""))
        elif self.command == "DELETE" and ident:
            if card_scope:
                db.execute("DELETE FROM usages WHERE board=? AND card=? AND file=?", (board, card, ident))
                db.execute("DELETE FROM files WHERE scope=? AND id=?", (scope, ident))
            else:
                deleted = db.execute("""DELETE FROM files WHERE scope=? AND id=?
                    AND NOT EXISTS(SELECT 1 FROM usages WHERE file=id)""", (scope, ident))
                if not deleted.rowcount and db.execute("SELECT 1 FROM files WHERE scope=? AND id=?",
                                                       (scope, ident)).fetchone():
                    return self.send(409, {"error": "Файл используется в приложениях"})
            return self.send(200, {})
        elif self.command == "POST":
            if card_scope:
                key = source_id(arg("source"))
                db.execute("""INSERT OR IGNORE INTO usages
                    SELECT id,?,? FROM files WHERE scope=? AND id=?""",
                    (board, card, "user:"+sub, key))
                if db.execute("SELECT 1 FROM usages WHERE file=? AND board=? AND card=?",
                              (key, board, card)).fetchone():
                    return self.send(200, {"id": key})
            else:
                name = label(arg("name"))
                folder = label(arg("folder")) if arg("folder") else ""
                if ident:
                    if db.execute("UPDATE files SET name=?,folder=? WHERE id=? AND scope=?",
                                  (name, folder, ident, scope)).rowcount:
                        return self.send(200, {"id": ident})
                else:
                    size = int(self.headers.get("Content-Length", "-1"))
                    if not 0 <= size <= LIMIT:
                        return self.send(413, {"error": "До 50 МБ на файл"})
                    data = self.rfile.read(size)
                    if len(data) != size:
                        raise ValueError()
                    key = secrets.token_hex(16)
                    db.execute("INSERT INTO files VALUES(?,?,?,?,?,?,?)", (key, sub, scope, name, folder, now, data))
                    return self.send(201, {"id": key})
        self.send(404, {"error": "Файл не найден"})


if __name__ == "__main__":
    initialize()
    Thread(target=maintain_files, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", 18742), Handler)
    server.oidc = OIDC(ISSUER, "files", (ROOT / "client.key").read_text().strip(), HOME + "/sso/callback")
    server.serve_forever()
