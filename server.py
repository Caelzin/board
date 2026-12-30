"""Single-process kanban HTTP server backed by SQLite."""
import argparse
import agent_api
import notifications
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit
from deploy.directory import DirectoryUnavailable, EndlsDirectory

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("BOARD_DATA", ROOT / "data"))
SESSION_AGE = 30 * 86400
PUBLIC_HOST = "board.endls.ru"
LOGIN_FAILURES = {}


@contextmanager
def database():
    connection = sqlite3.connect(DATA / "board.sqlite3", timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def password_hash(password, salt):
    return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()


def initialize():
    DATA.mkdir(parents=True, exist_ok=True)
    with database() as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, salt TEXT, hash TEXT);
            CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, name TEXT, expires INTEGER);
            CREATE TABLE IF NOT EXISTS api_tokens (
                id TEXT PRIMARY KEY, account TEXT NOT NULL, digest TEXT UNIQUE NOT NULL,
                label TEXT NOT NULL, scopes TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER
            );
            CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, owner TEXT, revision INTEGER, content TEXT);
            CREATE TABLE IF NOT EXISTS comments (
                id TEXT PRIMARY KEY, board TEXT NOT NULL, card TEXT NOT NULL, account TEXT NOT NULL,
                text TEXT NOT NULL, created INTEGER NOT NULL, edited INTEGER
            );
            CREATE INDEX IF NOT EXISTS comments_card ON comments(board,card);
            CREATE TABLE IF NOT EXISTS members (board TEXT, name TEXT, role TEXT, PRIMARY KEY(board,name));
            CREATE TABLE IF NOT EXISTS board_invites (digest TEXT PRIMARY KEY, board TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS oidc_accounts (
                issuer TEXT NOT NULL, subject TEXT NOT NULL, account_id TEXT NOT NULL UNIQUE,
                PRIMARY KEY (issuer, subject)
            );
            CREATE TABLE IF NOT EXISTS oidc_links (
                browser TEXT PRIMARY KEY, account_id TEXT NOT NULL, token TEXT NOT NULL, expires INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS oidc_android (
                attempt TEXT PRIMARY KEY, challenge TEXT NOT NULL, account_id TEXT, expires INTEGER NOT NULL
            );
        """)
        db.executescript(notifications.SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        columns = {column["name"] for column in db.execute("PRAGMA table_info(users)")}
        if "display_name" not in columns:
            db.execute("ALTER TABLE users ADD COLUMN display_name TEXT")
        if "admin" not in columns:
            db.execute("ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0")
            db.execute("ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1")
            db.execute("ALTER TABLE users ADD COLUMN account_id TEXT")
            db.execute("UPDATE users SET account_id=lower(hex(randomblob(16)))")
            db.execute("UPDATE users SET admin=1 WHERE name=(SELECT name FROM users ORDER BY name!='owner', rowid LIMIT 1)")
        for row in db.execute("SELECT id,revision,content FROM boards").fetchall():
            content = json.loads(row["content"])
            if "columns" in content and not content.get("columnVersion"):
                migrate_columns(content)
                content["legacyRevision"] = row["revision"]
                db.execute("UPDATE boards SET content=?,revision=revision+1 WHERE id=?", (json.dumps(content), row["id"]))


def credentials(password):
    if not isinstance(password, str) or not 12 <= len(password) <= 256:
        raise ValueError()
    salt = secrets.token_hex(16)
    return salt, password_hash(password, salt)


def account_name(name):
    if not isinstance(name, str) or not re.fullmatch(r"[\w.@-]{1,80}", name.strip()):
        raise ValueError()
    return name.strip()


def user_exists(db, name):
    return db.execute("SELECT 1 FROM users WHERE lower(name)=lower(?)", (name,)).fetchone()


def sso_user(db, identity, login, allow_new):
    display_name = login.strip() if isinstance(login, str) and 0 < len(login.strip()) <= 255 else None
    user = db.execute("""
        SELECT u.name,u.account_id,u.active FROM users u JOIN oidc_accounts o ON o.account_id=u.account_id
        WHERE o.issuer=? AND o.subject=?
    """, identity).fetchone()
    if user:
        if user["active"] and display_name:
            db.execute("UPDATE users SET display_name=? WHERE account_id=? AND display_name IS NOT ?",
                       (display_name, user["account_id"], display_name))
        return user if user["active"] else None
    if not allow_new:
        return None
    try:
        base = account_name(login)
    except ValueError:
        base = "endls-" + secrets.token_hex(4)
    name = base
    while user_exists(db, name):
        name = f"{base[:71]}-{secrets.token_hex(4)}"
    account_id = secrets.token_hex(16)
    salt, digest = credentials(secrets.token_urlsafe(32))
    db.execute("INSERT INTO users (name,salt,hash,account_id,display_name) VALUES (?,?,?,?,?)",
               (name, salt, digest, account_id, display_name))
    db.execute("INSERT INTO oidc_accounts VALUES (?,?,?)", (*identity, account_id))
    return {"name": name, "account_id": account_id}


def insert_user(db, name, password):
    salt, digest = credentials(password)
    db.execute("INSERT INTO users (name,salt,hash,admin,account_id) VALUES (?,?,?,?,?)", (
        name, salt, digest, not db.execute("SELECT 1 FROM users LIMIT 1").fetchone(), secrets.token_hex(16)
    ))


def save_user(name, password):
    name = account_name(name)
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if user_exists(db, name):
            raise ValueError("Логин занят")
        insert_user(db, name, password)


def account_route(db, path, method, body, user, token):
    name = user["name"]
    if path == "/api/account" and method == "PUT":
        previous = body.get("currentPassword")
        if not isinstance(previous, str) or len(previous) > 256 or not hmac.compare_digest(
            password_hash(previous, user["salt"]), user["hash"]
        ):
            return 403, {"error": "Текущий пароль неверен"}
        updated = account_name(body.get("name", name))
        if updated != name and db.execute("SELECT 1 FROM users WHERE lower(name)=lower(?) AND name!=?", (updated, name)).fetchone():
            return 409, {"error": "Логин уже занят"}
        if "password" in body:
            salt, digest = credentials(body["password"])
            db.execute("UPDATE users SET salt=?,hash=? WHERE name=?", (salt, digest, name))
            db.execute("DELETE FROM sessions WHERE name=? AND token!=?", (name, token))
        if updated != name:
            db.execute("UPDATE users SET name=? WHERE name=?", (updated, name))
            db.execute("UPDATE sessions SET name=? WHERE name=?", (updated, name))
            db.execute("UPDATE boards SET owner=? WHERE owner=?", (updated, name))
            db.execute("UPDATE members SET name=? WHERE name=?", (updated, name))
            for row in db.execute("SELECT id,content FROM boards").fetchall():
                content = json.loads(row["content"])
                modified = False
                for card in content.get("cards", []):
                    people = card_assignees(card)
                    if name in people:
                        card["assignees"] = list(dict.fromkeys(updated if person == name else person for person in people))
                        card.pop("assignee", None)
                        modified = True
                if modified:
                    db.execute("UPDATE boards SET content=?,revision=revision+1 WHERE id=?", (json.dumps(content), row["id"]))
        return 200, {"name": updated}
    if path != "/api/admin/users":
        return 404, {"error": "Маршрут не найден"}
    if not user["admin"]:
        return 403, {"error": "Требуются права администратора"}
    if method == "GET":
        return 200, {"users": [dict(row) for row in db.execute("SELECT name,admin,active FROM users ORDER BY name")]}
    if method == "POST":
        target = account_name(body["name"])
        if user_exists(db, target):
            return 409, {"error": "Логин уже занят"}
        insert_user(db, target, body["password"])
        return 201, {}
    if method == "PUT":
        target = db.execute("SELECT name,admin,active FROM users WHERE name=?", (body["name"],)).fetchone()
        if not target:
            return 404, {"error": "Пользователь не найден"}
        if target["name"] == name:
            return 403, {"error": "Для своего аккаунта используй настройки профиля"}
        admin, active = body.get("admin", bool(target["admin"])), body.get("active", bool(target["active"]))
        if not isinstance(admin, bool) or not isinstance(active, bool):
            raise ValueError()
        db.execute("UPDATE users SET admin=?,active=? WHERE name=?", (admin, active, target["name"]))
        if "password" in body:
            salt, digest = credentials(body["password"])
            db.execute("UPDATE users SET salt=?,hash=? WHERE name=?", (salt, digest, target["name"]))
        if not active or "password" in body or body.get("revoke") is True:
            db.execute("DELETE FROM sessions WHERE name=?", (target["name"],))
        return 200, {}
    return 405, {"error": "Метод не поддерживается"}


def update_member(db, ident, owner, body, directory=None, issuer=None):
    member, access = body["name"], body["role"]
    subject = body.get("subject")
    if not isinstance(member, str) or access not in {"editor", "viewer", "none"}:
        raise ValueError()
    if subject is not None:
        if not isinstance(subject, str) or not 1 <= len(subject) <= 128 or access == "none":
            raise ValueError()
        if not directory or not issuer:
            return 503, {"error": "Поиск Endls временно недоступен"}
        person = directory.resolve(subject)
        if not person:
            return 404, {"error": "Аккаунт Endls больше недоступен"}
        user = sso_user(db, (issuer, person["id"]), person["name"], True)
        if not user:
            return 403, {"error": "Доступ этого аккаунта к доскам отключён"}
        member = user["name"]
    if member == owner:
        return 400, {"error": "У владельца уже есть доступ"}
    if access == "none":
        db.execute("UPDATE members SET role='former' WHERE board=? AND name=?", (ident, member))
    else:
        if not db.execute("SELECT 1 FROM users WHERE name=?", (member,)).fetchone():
            return 404, {"error": "Выбери участника из результатов поиска Endls"}
        db.execute("INSERT OR REPLACE INTO members VALUES (?,?,?)", (ident, member, access))
    return 200, {}


def board_members(db, ident, include_former=False):
    return [dict(member) for member in db.execute(
        """SELECT m.name,m.role,u.display_name AS displayName
           FROM members m LEFT JOIN users u ON u.name=m.name
           WHERE m.board=? AND (m.role!='former' OR ?) ORDER BY m.name""",
        (ident, include_former)
    )]


def migrate_columns(content, ident="__completed__"):
    while any(column["id"] == ident for column in content["columns"]):
        ident = secrets.token_hex(12)
    content["columns"].append({"id": ident, "title": content.pop("completedTitle", "Завершенные"), "completed": True})
    for card in content.get("cards", []):
        if card.get("done"):
            card["column"] = ident
    content["columnVersion"] = 1
    content["legacyCompletedId"] = ident


def card_assignees(card):
    return card.get("assignees", [card["assignee"]] if card.get("assignee") else [])


def board_snapshot(db, row):
    ident, role = row["id"], row["role"]
    content = json.loads(row["content"])
    all_members = board_members(db, ident, include_former=True)
    members = [member for member in all_members if member["role"] != "former"]
    assignees = [row["owner"], *(member["name"] for member in members)]
    allowed = {row["owner"], *(member["name"] for member in all_members)}
    for card in content.get("cards", []):
        card["assignees"] = [name for name in card_assignees(card) if name in allowed]
        card.pop("assignee", None)
    result = {"id": ident, "role": role, "revision": row["revision"], "content": content}
    result["commentCounts"] = dict(db.execute(
        "SELECT card, COUNT(*) FROM comments WHERE board=? GROUP BY card", (ident,)
    ))
    names = set(assignees if role in {"owner", "editor"} else [])
    names.update(name for card in content.get("cards", []) for name in card["assignees"])
    result["displayNames"] = {name: nickname for name, nickname in db.execute("""
        SELECT name,display_name FROM users WHERE display_name IS NOT NULL AND
        (name=? OR name IN (SELECT name FROM members WHERE board=?))
    """, (row["owner"], ident)) if name in names}
    if role in {"owner", "editor"}:
        result["assignees"] = assignees
        if role == "owner":
            result["members"] = members
    return result


def valid_board(board):
    if not isinstance(board, dict) or not isinstance(board.get("title"), str) or not 1 <= len(board["title"].strip()) <= 300:
        return False
    description = board.get("description", "")
    if not isinstance(description, str) or len(description) > 20000:
        return False
    if "completedTitle" in board and (
        not isinstance(board["completedTitle"], str) or not 1 <= len(board["completedTitle"].strip()) <= 300
    ):
        return False
    ids = {}
    for key in ("columns", "lanes", "cards"):
        items = board.get(key)
        if not isinstance(items, list) or len(items) > (1001 if key == "columns" else 1000):
            return False
        ids[key] = set()
        for item in items:
            if not isinstance(item, dict):
                return False
            ident, title = item.get("id"), item.get("title", "" if key == "lanes" else None)
            if not isinstance(ident, str) or not ident or ident in ids[key]:
                return False
            if not isinstance(title, str) or (key != "lanes" and (len(title) > 300 or not title.strip())):
                return False
            if key == "columns" and not isinstance(item.get("completed", False), bool):
                return False
            ids[key].add(ident)
    if not ids["lanes"]:
        return False
    for card in board["cards"]:
        if card.get("column") not in ids["columns"] or card.get("lane") not in ids["lanes"]:
            return False
        subtasks = card.get("subtasks", [])
        if not isinstance(subtasks, list) or len(subtasks) > 200:
            return False
        if any(not isinstance(task, dict) or not isinstance(task.get("title"), str) or not task["title"].strip()
               or not isinstance(task.get("id"), str) or not isinstance(task.get("done"), bool) for task in subtasks):
            return False
        if any(not isinstance(card.get(key, ""), str) for key in ("description", "assignee", "due")):
            return False
        assignees = card_assignees(card)
        if (not isinstance(assignees, list) or any(not isinstance(name, str) or not name for name in assignees)
                or len(set(assignees)) != len(assignees)):
            return False
        if card.get("priority", "normal") not in ("low", "normal", "high"):
            return False
        if not isinstance(card.get("done", False), bool):
            return False
    return True


class Handler(BaseHTTPRequestHandler):
    timeout = 15
    sso = None
    sso_only = False
    directory = None

    def log_request(self, code="-", size="-"):
        path = urlsplit(self.path).path
        if path.startswith("/sso/"):
            self.log_message('"%s %s" %s %s', self.command, path, str(code), str(size))
        else:
            super().log_request(code, size)

    def sso_response(self, parsed):
        from deploy.oidc import OIDC_ERRORS

        secure = "; Secure" if self.sso.callback.startswith("https:") else ""
        clear_attempt = "board_sso=; Path=/sso; HttpOnly; SameSite=Lax; Max-Age=0" + secure
        failure = {"Location": "/?sso=unavailable", "Set-Cookie": clear_attempt, "Referrer-Policy": "no-referrer"}
        headers = failure.copy()
        try:
            if parsed.path in {"/sso/login", "/sso/android/start"}:
                android = parsed.path == "/sso/android/start"
                flow, hint = None, None
                if android:
                    challenge = parse_qs(parsed.query, max_num_fields=4)["challenge"][0]
                    if not re.fullmatch(r"[0-9a-f]{64}", challenge):
                        raise ValueError()
                if self.sso_only:
                    query = parse_qs(parsed.query, max_num_fields=4)
                    flow = query.get("flow", [""])[0]
                    if not re.fullmatch(r"[a-f0-9]{32}", flow):
                        headers["Location"] = self.sso_picker(challenge=challenge if android else None)
                        return self.send_data(303, b"", "text/plain", headers)
                    hint = query.get("account", [None])[0]
                    if hint is not None and (len(hint) > 160 or not hint.isprintable()):
                        raise ValueError()
                if flow:
                    location, browser = self.sso.begin(
                        intent="android" if android else "login",
                        login_hint=hint, force_login=hint is None, context=(flow, hint, False),
                    )
                else:
                    location, browser = self.sso.begin(intent="android" if android else "login")
                if android:
                    now = int(time.time())
                    with database() as db:
                        db.execute("DELETE FROM oidc_android WHERE expires<=?", (now,))
                        db.execute("INSERT INTO oidc_android VALUES (?,?,NULL,?)", (browser, challenge, now + 300))
                headers.update(Location=location, **{"Set-Cookie": self.sso.attempt_cookie(browser)})
            else:
                values = parse_qs(parsed.query, max_num_fields=12)
                browser = SimpleCookie(self.headers.get("Cookie", ""))["board_sso"].value
                identity, intent, login, context = self.sso.finish(
                    values["state"][0], browser, values["code"][0], include_intent=True,
                )
                if context:
                    flow, hint, forced = context
                    if hint and login != hint:
                        if forced:
                            return self.send_data(303, b"", "text/plain", headers)
                        location, retry_browser = self.sso.begin(
                            intent=intent, login_hint=hint, force_login=True, context=(flow, hint, True),
                        )
                        if intent == "android":
                            with database() as db:
                                db.execute("UPDATE oidc_android SET attempt=? WHERE attempt=? AND account_id IS NULL",
                                           (retry_browser, browser))
                        headers.update(Location=location, **{"Set-Cookie": self.sso.attempt_cookie(retry_browser)})
                        return self.send_data(303, b"", "text/plain", headers)
                now = int(time.time())
                with database() as db:
                    db.execute("BEGIN IMMEDIATE")
                    link = db.execute("DELETE FROM oidc_links WHERE browser=? RETURNING *", (browser,)).fetchone()
                    if intent == "link" and link and not self.sso_only:
                        local = db.execute("""
                            SELECT u.account_id FROM users u JOIN sessions s ON s.name=u.name
                            WHERE u.account_id=? AND u.active=1 AND s.token=? AND s.expires>?
                        """, (link["account_id"], link["token"], now)).fetchone()
                        if local and link["expires"] > now:
                            db.execute("INSERT OR IGNORE INTO oidc_accounts VALUES (?,?,?)", (*identity, local[0]))
                            bound = db.execute("SELECT account_id FROM oidc_accounts WHERE issuer=? AND subject=?", identity).fetchone()
                            if bound and bound[0] == local[0]:
                                headers["Location"] = "/?sso=linked"
                    elif intent in {"login", "android"} and not link:
                        attempt = None
                        if intent == "android":
                            attempt = db.execute("DELETE FROM oidc_android WHERE attempt=? AND account_id IS NULL RETURNING *", (browser,)).fetchone()
                        if intent == "login" or (attempt and attempt["expires"] > now):
                            user = sso_user(db, identity, login, self.sso_only)
                            if user and attempt:
                                ticket = secrets.token_urlsafe(32)
                                db.execute("INSERT INTO oidc_android VALUES (?,?,?,?)", (
                                    ticket, attempt["challenge"], user["account_id"], now + 120
                                ))
                                headers["Location"] = "/sso/android/return?ticket=" + ticket
                                if context:
                                    headers["Location"] = self.sso_picker(flow, login, attempt["challenge"], ticket)
                            elif user:
                                session = "sso." + secrets.token_urlsafe(32)
                                db.execute("DELETE FROM sessions WHERE expires<? OR token=?", (now, self.token()))
                                db.execute("INSERT INTO sessions VALUES (?,?,?)", (
                                    hashlib.sha256(session.encode()).hexdigest(), user["name"], now + SESSION_AGE
                                ))
                                headers["Location"] = self.sso_picker(flow, login) if context else "/"
                                headers["Set-Cookie"] = f"board_session={session}; Path=/; HttpOnly; SameSite=Strict; Max-Age={SESSION_AGE}" + secure
        except (*OIDC_ERRORS, sqlite3.Error):
            headers = failure
        return self.send_data(303, b"", "text/plain", headers)

    def sso_picker(self, flow=None, login=None, challenge=None, ticket=None):
        issuer = urlsplit(self.sso.issuer)
        app = {"app": "board"}
        result = {"flow": flow, "account": login or ""} if flow else {}
        if challenge:
            app["android"] = challenge
        if ticket:
            result["ticket"] = ticket
        return urlunsplit((issuer.scheme, issuer.netloc, "/sign-in/", urlencode(app), urlencode(result)))

    def sso_android_exchange(self):
        headers = {"Location": "/?sso=unavailable", "Referrer-Policy": "no-referrer"}
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length < 512 or self.headers.get_content_type() != "application/x-www-form-urlencoded":
                raise ValueError()
            form = parse_qs(self.rfile.read(length).decode("ascii"), max_num_fields=4)
            ticket, verifier = form["ticket"][0], form["verifier"][0]
            if not all(re.fullmatch(r"[A-Za-z0-9_-]{43}", value) for value in (ticket, verifier)):
                raise ValueError()
            challenge = hashlib.sha256(verifier.encode()).hexdigest()
            now = int(time.time())
            with database() as db:
                attempt = db.execute("""
                    DELETE FROM oidc_android WHERE attempt=? AND challenge=? AND expires>? AND account_id IS NOT NULL
                    RETURNING account_id
                """, (ticket, challenge, now)).fetchone()
                user = attempt and db.execute("SELECT name FROM users WHERE account_id=? AND active=1", (attempt[0],)).fetchone()
                if user:
                    session = "sso." + secrets.token_urlsafe(32)
                    db.execute("DELETE FROM sessions WHERE expires<? OR token=?", (now, self.token()))
                    db.execute("INSERT INTO sessions VALUES (?,?,?)", (
                        hashlib.sha256(session.encode()).hexdigest(), user[0], now + SESSION_AGE
                    ))
            if user:
                headers["Location"] = "/?sso=android"
                headers["Set-Cookie"] = f"board_session={session}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age={SESSION_AGE}"
        except (ValueError, KeyError, sqlite3.Error):
            pass
        return self.send_data(303, b"", "text/plain", headers)

    def sso_android_return(self, parsed):
        try:
            ticket = parse_qs(parsed.query, max_num_fields=4).get("ticket", [""])[0]
        except ValueError:
            ticket = ""
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", ticket):
            return self.reply(400, {"error": "Вход не завершён"})
        page = (
            '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" '
            'content="width=device-width, initial-scale=1"><title>Доски</title><link rel="stylesheet" href="/style.css">'
            '<main><h1>Вход подтверждён</h1><p><a href="intent://board.endls.ru/sso/android/return?ticket='
            + ticket + '#Intent;scheme=https;package=ru.endls.board;end">Открыть Доски</a></p></main></html>'
        )
        return self.send_data(200, page.encode(), "text/html; charset=utf-8", {"Referrer-Policy": "no-referrer"})

    def sso_link(self, body):
        from deploy.oidc import OIDC_ERRORS

        token = self.token()
        with database() as db:
            user = db.execute("""
                SELECT u.account_id,u.salt,u.hash FROM users u JOIN sessions s ON s.name=u.name
                WHERE s.token=? AND s.expires>? AND u.active=1
            """, (token, int(time.time()))).fetchone()
        if not user:
            return 401, {"error": "Войди в аккаунт"}
        previous = body.get("password")
        if not isinstance(previous, str) or len(previous) > 256 or not hmac.compare_digest(
            password_hash(previous, user["salt"]), user["hash"]
        ):
            return 403, {"error": "Текущий пароль неверен"}
        try:
            location, browser = self.sso.begin(intent="link")
        except OIDC_ERRORS:
            return 503, {"error": "Единый вход временно недоступен"}
        now = int(time.time())
        with database() as db:
            db.execute("DELETE FROM oidc_links WHERE expires<=?", (now,))
            db.execute("INSERT INTO oidc_links VALUES (?,?,?,?)", (browser, user["account_id"], token, now + 300))
        return 200, {"url": location}, {"Set-Cookie": self.sso.attempt_cookie(browser)}

    def send_data(self, status, content, mime, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(content)

    def reply(self, status, data, headers=None):
        self.send_data(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8", headers)

    def read_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= 750_000 or self.headers.get_content_type() != "application/json":
            raise ValueError()
        result = json.loads(self.rfile.read(length))
        if not isinstance(result, dict):
            raise ValueError()
        return result

    def token(self, *, require_sso=False):
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        value = cookie["board_session"].value if "board_session" in cookie else ""
        if not value or (require_sso and not value.startswith("sso.")):
            return ""
        return hashlib.sha256(value.encode()).hexdigest()

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        if self.sso:
            if self.command == "GET" and path in {"/sso/login", "/sso/callback", "/sso/android/start"}:
                return self.sso_response(parsed)
            if self.command == "GET" and path == "/sso/android/return":
                return self.sso_android_return(parsed)
            if self.command == "POST" and path == "/sso/android/exchange":
                return self.sso_android_exchange()
        if self.command == "GET" and path == "/favicon.ico":
            return self.send_data(200, (ROOT / "web" / "favicon.ico").read_bytes(), "image/vnd.microsoft.icon")
        static = {
            "/": ("index.html", "text/html"),
            "/app.js": ("app.js", "text/javascript"),
            "/style.css": ("style.css", "text/css"),
            "/sortable.min.js": ("sortable.min.js", "text/javascript"),
            "/sortable.LICENSE.txt": ("sortable.LICENSE.txt", "text/plain"),
            "/sw.js": ("sw.js", "text/javascript"),
            "/openapi.json": ("openapi.json", "application/json"),
            "/.well-known/assetlinks.json": ("assetlinks.json", "application/json"),
        }
        if self.command == "GET" and path in static:
            name, mime = static[path]
            return self.send_data(200, (ROOT / "web" / name).read_bytes(), mime + "; charset=utf-8")
        self.api()

    do_POST = do_PUT = do_DELETE = do_PATCH = do_GET

    def api(self):
        url = urlsplit(self.path)
        path = url.path
        if not path.startswith("/api/"):
            return self.reply(404, {"error": "Страница не найдена"})
        personal = path.startswith("/api/v1/")
        if self.command == "PATCH" and not personal and path != "/api/comments":
            return self.reply(405, {"error": "Метод не поддерживается"})
        if self.command != "GET" and not personal:
            origin = self.headers.get("Origin")
            host = self.headers.get("Host", "")
            if origin not in {f"https://{PUBLIC_HOST}", f"http://{host}"} or (
                origin == f"http://{host}" and host.split(":")[0] not in {"localhost", "127.0.0.1"}
            ):
                return self.reply(403, {"error": "Запрос с другого сайта"})
        try:
            empty_delete = self.command == "DELETE" and (
                personal or path in ("/api/comments", "/api/notifications") or path.startswith("/api/tokens/")
            )
            body = self.read_body() if self.command != "GET" and not empty_delete else {}
            if self.sso and path == "/api/sso/link" and self.command == "POST":
                if self.sso_only:
                    return self.reply(403, {"error": "Войди через Endls"})
                return self.reply(*self.sso_link(body))
            with database() as db:
                if self.command != "GET" or personal:
                    db.execute("BEGIN IMMEDIATE")
                elif path in ("/api/boards", "/api/comments", "/api/notifications", "/api/watch"):
                    db.execute("BEGIN")
                result = self.route(db, path, body, parse_qs(url.query, keep_blank_values=True))
            self.reply(*result)
        except (ValueError, KeyError, TypeError):
            self.reply(400, {"error": "Некорректные данные"})
        except sqlite3.OperationalError:
            self.reply(503, {"error": "Хранилище временно недоступно"})
        except DirectoryUnavailable:
            self.reply(503, {"error": "Поиск Endls временно недоступен"})

    def route(self, db, path, body, query=None):
        query = query or {}
        method = self.command
        now = int(time.time())
        if path == "/api/health" and method == "GET":
            return 200, {"ok": True}
        if path.startswith("/api/v1/"):
            return agent_api.route(db, self.headers.get("Authorization", ""), method, path, query,
                                   body, now, valid_board, board_snapshot)
        if path == "/api/sso" and method == "GET":
            return 200, {"enabled": self.sso is not None, "required": self.sso_only}
        secure = "; Secure" if self.headers.get("Origin") == f"https://{PUBLIC_HOST}" else ""
        cookie = "board_session={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}" + secure
        if path == "/api/login" and method == "POST":
            if self.sso_only:
                return 403, {"error": "Войди через Endls"}
            name, password = body.get("name"), body.get("password")
            if not isinstance(name, str) or not isinstance(password, str) or len(password) > 256:
                raise ValueError()
            user = db.execute("SELECT * FROM users WHERE name=?", (name,)).fetchone()
            key = name if user else None
            count, reset = LOGIN_FAILURES.get(key, (0, now + 60))
            if now >= reset:
                count, reset = 0, now + 60
            if count >= 8:
                return 429, {"error": "Слишком много попыток. Попробуй через минуту."}
            calculated = password_hash(password, user["salt"] if user else "00" * 16)
            if not user or not user["active"] or not hmac.compare_digest(calculated, user["hash"]):
                LOGIN_FAILURES[key] = (count + 1, reset)
                return 401, {"error": "Неверный логин или пароль"}
            LOGIN_FAILURES.pop(key, None)
            token = secrets.token_urlsafe(32)
            digest = hashlib.sha256(token.encode()).hexdigest()
            db.execute("DELETE FROM sessions WHERE expires<? OR token=?", (now, self.token()))
            db.execute("INSERT INTO sessions VALUES (?,?,?)", (digest, name, now + SESSION_AGE))
            return 200, {"name": name}, {"Set-Cookie": cookie.format(token, SESSION_AGE)}
        if path == "/api/logout" and method == "POST":
            db.execute("DELETE FROM sessions WHERE token=?", (self.token(),))
            return 200, {}, {"Set-Cookie": cookie.format("", 0)}
        token = self.token(require_sso=self.sso_only)
        session = db.execute("""
            SELECT u.* FROM sessions s JOIN users u ON u.name=s.name
            WHERE s.token=? AND s.expires>? AND u.active=1
        """, (token, now)).fetchone()
        if not session:
            return 401, {"error": "Войди в аккаунт"}
        name = session["name"]
        if path == "/api/notifications":
            return notifications.inbox(db, session["account_id"], method, query, body)
        if path == "/api/watch":
            return notifications.watch(db, session["account_id"], name, method, query, body)
        if path == "/api/comments":
            highlight = method == "GET" and query.pop("highlight", None) == ["1"]
            return agent_api.comments(db, session["account_id"], name, method, query, body, now, highlight=highlight)
        if path == "/api/tokens" or path.startswith("/api/tokens/"):
            return agent_api.tokens(db, session["account_id"], path, method, body, now)
        if path == "/api/invites/join" and method == "POST":
            secret = body.get("token")
            if not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret):
                raise ValueError()
            invite = db.execute("""
                SELECT b.id,b.owner FROM board_invites i JOIN boards b ON b.id=i.board WHERE i.digest=?
            """, (hashlib.sha256(secret.encode()).hexdigest(),)).fetchone()
            if not invite:
                return 404, {"error": "Приглашение больше недоступно"}
            if invite["owner"] != name:
                updated = db.execute("""
                    INSERT INTO members VALUES (?,?,'editor')
                    ON CONFLICT(board,name) DO UPDATE SET role='editor' WHERE members.role!='editor'
                """, (invite["id"], name)).rowcount
                if updated:
                    db.execute("UPDATE boards SET revision=revision+1 WHERE id=?", (invite["id"],))
            return 200, {"id": invite["id"]}
        if path == "/api/account" or path.startswith("/api/admin/"):
            if self.sso_only and (
                path == "/api/account" or method == "POST" or "password" in body
            ):
                return 403, {"error": "Настройки входа управляются в Endls"}
            return account_route(db, path, method, body, session, token)
        if path == "/api/boards" and method == "GET":
            rows = db.execute("""
                SELECT b.*, CASE WHEN b.owner=? THEN 'owner' ELSE m.role END AS role
                FROM boards b LEFT JOIN members m ON m.board=b.id AND m.name=? AND m.role IN ('editor','viewer')
                WHERE b.owner=? OR m.name IS NOT NULL ORDER BY b.rowid
            """, (name, name, name)).fetchall()
            result = {"name": name, "displayName": session["display_name"] or name,
                      "admin": bool(session["admin"]), "accountId": session["account_id"], "boards": [
                {"id": row["id"], "title": json.loads(row["content"])["title"], "role": row["role"]} for row in rows
            ]}
            if "active" in query:
                result["inbox"] = notifications.summary(db, session["account_id"])
                selected = next((row for row in rows if row["id"] == query["active"][0]), rows[0] if rows else None)
                result["board"] = board_snapshot(db, selected) if selected else None
            return 200, result
        if path == "/api/boards" and method == "POST":
            ident = secrets.token_hex(12)
            content = {
                "title": body["title"],
                "columns": [{"id": "todo", "title": "Сделать"},
                            {"id": "__completed__", "title": "Завершено", "completed": True}],
                "columnVersion": 1,
                "lanes": [{"id": "main", "title": "Основной"}],
                "cards": [],
            }
            if not valid_board(content):
                raise ValueError()
            db.execute("INSERT INTO boards VALUES (?,?,?,?)", (ident, name, 1, json.dumps(content)))
            return 201, {"id": ident}
        parts = path.split("/")
        search = len(parts) == 5 and parts[4] == "participants" and method == "GET"
        action = parts[4] if len(parts) == 5 and method == "POST" and parts[4] in {"invite", "leave"} else None
        if (len(parts) != 4 and not search and not action) or parts[2] != "boards":
            return 404, {"error": "Маршрут не найден"}
        ident = parts[3]
        row = db.execute("""
            SELECT b.*, CASE WHEN b.owner=? THEN 'owner' ELSE m.role END AS role
            FROM boards b LEFT JOIN members m ON m.board=b.id AND m.name=? AND m.role IN ('editor','viewer') WHERE b.id=?
        """, (name, name, ident)).fetchone()
        if not row or not row["role"]:
            return 404, {"error": "Доска недоступна"}
        role = row["role"]
        if action == "invite":
            if role != "owner":
                return 403, {"error": "Недостаточно прав"}
            secret = secrets.token_urlsafe(32)
            db.execute("INSERT INTO board_invites VALUES (?,?)", (hashlib.sha256(secret.encode()).hexdigest(), ident))
            return 201, {"token": secret}
        if action == "leave":
            if role == "owner":
                return 403, {"error": "Владелец не может покинуть свою доску"}
            db.execute("UPDATE members SET role='former' WHERE board=? AND name=?", (ident, name))
            db.execute("UPDATE boards SET revision=revision+1 WHERE id=?", (ident,))
            return 200, {}
        if search:
            if role != "owner":
                return 403, {"error": "Недостаточно прав"}
            term = query.get("q", [""])[0].strip()
            if not 2 <= len(term) <= 90:
                return 200, {"people": []}
            if self.directory:
                return 200, {"people": self.directory.search(term)}
            if self.sso:
                return 503, {"error": "Поиск Endls временно недоступен"}
            return 200, {"people": [dict(user) for user in db.execute(
                "SELECT name FROM users WHERE active=1 AND instr(lower(name), lower(?)) > 0 ORDER BY name LIMIT 15",
                (term,),
            )]}
        if method == "GET":
            return 200, board_snapshot(db, row)
        if method == "DELETE":
            if role != "owner":
                return 403, {"error": "Удалить доску может только владелец"}
            db.execute("DELETE FROM members WHERE board=?", (ident,))
            db.execute("DELETE FROM board_invites WHERE board=?", (ident,))
            db.execute("DELETE FROM comments WHERE board=?", (ident,))
            db.execute("DELETE FROM boards WHERE id=?", (ident,))
            return 200, {}
        if method == "PUT":
            if role not in {"owner", "editor"}:
                return 403, {"error": "Доска доступна только для просмотра"}
            content = body["content"]
            original = json.loads(row["content"])
            legacy_revision = original.get("legacyRevision")
            upgrade_draft = (
                isinstance(content, dict) and not content.get("columnVersion") and
                legacy_revision is not None and row["revision"] == legacy_revision + 1 and
                body.get("revision") == legacy_revision
            )
            if body.get("revision") != row["revision"] and not upgrade_draft and body.get("overwrite") is not True:
                return 409, {"error": "Доску уже изменили. Обнови её и повтори действие."}
            if role != "owner" and isinstance(content, dict):
                if "description" in original:
                    content["description"] = original["description"]
                else:
                    content.pop("description", None)
            if not valid_board(content):
                raise ValueError()
            if upgrade_draft:
                migrate_columns(content, original.get("legacyCompletedId", "__completed__"))
            unnamed_lanes = {lane["id"] for lane in original.get("lanes", []) if not lane.get("title", "").strip()}
            if any(not lane.get("title", "").strip() and lane["id"] not in unnamed_lanes for lane in content["lanes"]):
                return 400, {"error": "Укажи название лайна"}
            allowed = {row["owner"], *(member["name"] for member in board_members(db, ident))}
            previous = {card["id"]: card for card in original.get("cards", [])}
            retained = {card["id"] for card in content["cards"]}
            if content["columns"] and any(not card.get("done") for card_id, card in previous.items() if card_id not in retained):
                return 400, {"error": "Удалить можно только завершённую карточку"}
            completed = {column["id"] for column in content["columns"] if column.get("completed")}
            for card in content["cards"]:
                assignees = card_assignees(card)
                if set(assignees) - allowed - set(card_assignees(previous.get(card["id"], {}))):
                    return 400, {"error": "Выбери исполнителя из участников доски"}
                card["assignees"] = assignees
                card.pop("assignee", None)
                card["done"] = card["column"] in completed
            if "member" in body:
                if role != "owner":
                    return 403, {"error": "Недостаточно прав"}
                status, result = update_member(db, ident, name, body["member"])
                if status != 200:
                    return status, result
            content["columnVersion"] = 1
            content.pop("legacyRevision", None)
            content.pop("legacyCompletedId", None)
            revision = row["revision"] + 1
            for card in content["cards"]:
                old = previous.get(card["id"])
                if old != card:
                    notifications.emit(db, ident, card, session["account_id"], now, previous=old)
            for key in previous.keys() - retained:
                notifications.remove_card(db, ident, key)
            db.executemany("DELETE FROM comments WHERE board=? AND card=?",
                           [(ident, key) for key in previous.keys() - retained])
            db.execute("UPDATE boards SET content=?,revision=? WHERE id=?", (json.dumps(content), revision, ident))
            return 200, {"revision": revision}
        if method == "POST" and role == "owner":
            status, result = update_member(db, ident, name, body, self.directory, self.sso.issuer if self.sso else None)
            if status != 200:
                return status, result
            db.execute("UPDATE boards SET revision=revision+1 WHERE id=?", (ident,))
            return 200, {"members": board_members(db, ident)}
        return 403, {"error": "Недостаточно прав"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--add-user")
    parser.add_argument("--password-stdin", action="store_true")
    parser.add_argument("--sso-only", action="store_true")
    options = parser.parse_args()
    initialize()
    if options.add_user:
        import getpass
        import sys
        password = sys.stdin.readline().rstrip("\r\n") if options.password_stdin else getpass.getpass("Пароль: ")
        save_user(options.add_user, password)
    else:
        configured = [os.getenv("BOARD_OIDC_" + key) for key in ("ISSUER", "CLIENT_ID", "CLIENT_SECRET", "CALLBACK")]
        if options.sso_only and not all(configured):
            parser.error("--sso-only requires OIDC configuration")
        Handler.sso_only = options.sso_only
        if any(configured):
            if not all(configured):
                parser.error("Set all four BOARD_OIDC variables")
            from deploy.oidc import OIDC
            Handler.sso = OIDC(*configured)
            directory = DATA / "endls-directory.json"
            if directory.is_file():
                Handler.directory = EndlsDirectory(**json.loads(directory.read_text(encoding="utf-8")))
        ThreadingHTTPServer(("127.0.0.1", options.port), Handler).serve_forever()
