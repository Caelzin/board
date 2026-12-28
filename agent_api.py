import hashlib
import json
import re
import secrets
import notifications
from datetime import date
from urllib.parse import unquote
from uuid import uuid4


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def tokens(db, account, path, method, body, now):
    if path == "/api/tokens":
        if method == "GET":
            rows = db.execute("SELECT id,label,scopes,expires,used FROM api_tokens WHERE account=? ORDER BY rowid DESC", (account,))
            return 200, [dict(row, scopes=row["scopes"].split()) for row in rows]
        if method == "POST":
            label = body["label"].strip() if isinstance(body["label"], str) else ""
            days, scopes = body["days"], body["scopes"]
            if not 1 <= len(label) <= 80 or type(days) is not int or not 1 <= days <= 365:
                raise ValueError()
            if not isinstance(scopes, list) or not scopes or not set(scopes) <= {"read", "write", "delete"}:
                raise ValueError()
            secret = "board_" + secrets.token_urlsafe(32)
            db.execute("INSERT INTO api_tokens (id,account,digest,label,scopes,expires) VALUES (?,?,?,?,?,?)",
                       (uuid4().hex, account, digest(secret), label, " ".join(sorted(set(scopes))), now + days * 86400))
            return 201, {"token": secret}
    if method == "DELETE" and re.fullmatch(r"/api/tokens/[a-f0-9]{32}", path):
        if db.execute("DELETE FROM api_tokens WHERE id=? AND account=?", (path.split("/")[-1], account)).rowcount:
            return 200, {"ok": True}
    return 404, {"error": "Токен не найден"}


def day(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValueError()
    return date.fromisoformat(value).isoformat()


def comments(db, account, name, method, query, body, now, scopes=("read", "write", "delete"), *, highlight=False):
    if method not in ("GET", "POST", "PATCH", "DELETE"):
        return 405, {"error": "Метод не поддерживается"}
    keys = {"board", "card", "id"} if method in ("PATCH", "DELETE") else {"board", "card"}
    if query.keys() != keys or any(len(v) != 1 or not v[0] for v in query.values()):
        raise ValueError()
    board, card = query["board"][0], query["card"][0]
    row = db.execute("""
        SELECT b.content,b.owner, CASE WHEN b.owner=? THEN 'owner' ELSE m.role END AS role
        FROM boards b LEFT JOIN members m ON m.board=b.id AND m.name=?
        WHERE b.id=? AND (b.owner=? OR m.role IN ('editor','viewer'))
    """, (name, name, board, name)).fetchone()
    task = row and next((c for c in json.loads(row["content"])["cards"] if c["id"] == card), None)
    if not task:
        return 404, {"error": "Карточка недоступна"}
    editable = row["role"] != "viewer"
    if method == "GET":
        rows = db.execute("""
            SELECT c.id,c.text,c.created,c.edited,c.account,COALESCE(NULLIF(u.display_name,''),u.name) AS author
            FROM comments c JOIN users u ON u.account_id=c.account
            WHERE c.board=? AND c.card=? ORDER BY c.rowid
        """, (board, card))
        result = []
        for item in rows:
            data = dict(item)
            own = data.pop("account") == account
            data.update(canEdit=editable and own and "write" in scopes,
                        canDelete=editable and "delete" in scopes and (own or row["role"] == "owner"))
            result.append(data)
        if highlight:
            names = notifications.mentions(task.get("description", ""))
            for comment in result:
                names.update(notifications.mentions(comment["text"]))
            members = {row["owner"], *(m[0] for m in db.execute(
                "SELECT name FROM members WHERE board=? AND role IN ('editor','viewer')", (board,)))}
            return 200, {"comments": result, "mentions": sorted(names & members)}
        return 200, result
    if not editable:
        return 403, {"error": "Доска доступна только для чтения"}
    if method in ("POST", "PATCH"):
        text = body.get("text")
        if body.keys() != {"text"} or not isinstance(text, str) or not text.strip() or len(text) > 20000:
            return 400, {"error": "Введи комментарий до 20 000 символов"}
    if method == "POST":
        ident = uuid4().hex
        db.execute("INSERT INTO comments (id,board,card,account,text,created) VALUES (?,?,?,?,?,?)",
                   (ident, board, card, account, text, now))
        notifications.emit(db, board, task, account, now, comment=text)
        return 201, {"id": ident}
    ident = query["id"][0]
    item = db.execute("SELECT account,text FROM comments WHERE board=? AND card=? AND id=?",
                      (board, card, ident)).fetchone()
    if not item:
        return 404, {"error": "Комментарий не найден"}
    if item["account"] != account and not (method == "DELETE" and row["role"] == "owner"):
        return 403, {"error": "Недостаточно прав"}
    if method == "DELETE":
        db.execute("DELETE FROM comments WHERE id=?", (ident,))
    elif text != item["text"]:
        db.execute("UPDATE comments SET text=?,edited=? WHERE id=?", (text, now, ident))
        notifications.emit(db, board, task, account, now, comment=text, old_comment=item["text"])
    return 200, {"ok": True}


def route(db, auth, method, path, query, body, now, valid_board, board_snapshot):
    match = re.fullmatch(r"Bearer (board_[A-Za-z0-9_-]{43})", auth, re.I)
    token = match and db.execute("""
        SELECT t.id,t.scopes,t.account,u.name FROM api_tokens t JOIN users u ON u.account_id=t.account
        WHERE t.digest=? AND t.expires>? AND u.active=1
    """, (digest(match[1]), now)).fetchone()
    if not token:
        return 401, {"error": "Недействительный токен"}
    scope = {"GET": "read", "POST": "write", "PATCH": "write", "DELETE": "delete"}.get(method)
    if scope not in token["scopes"].split():
        return 403, {"error": "Недостаточно прав токена"}
    db.execute("UPDATE api_tokens SET used=? WHERE id=?", (now, token["id"]))
    name = token["name"]
    if path == "/api/v1/notifications":
        return notifications.inbox(db, token["account"], method, query, body)
    if path == "/api/v1/watch":
        return notifications.watch(db, token["account"], name, method, query, body)
    if path == "/api/v1/comments":
        return comments(db, token["account"], name, method, query, body, now, token["scopes"].split())
    match = re.fullmatch(r"/api/v1/(boards|cards)(?:/([^/]+))?", path)
    missing = 404, {"error": "Не найдено"}
    if not match:
        return missing
    resource, ident = match.groups()
    if ident:
        ident = unquote(ident)
    listing = resource == "cards" and not ident and method == "GET"
    if resource == "boards" and method != "GET":
        return missing
    if resource == "cards" and not listing and method not in (("PATCH", "DELETE") if ident else ("POST",)):
        return missing
    allowed = {"board", "assignee", "dueFrom", "dueTo", "done"} if listing else (
        {"board"} if method in ("PATCH", "DELETE") else set())
    if query.keys() - allowed or any(len(v) != 1 or not v[0] for v in query.values()):
        raise ValueError()
    q = {k: v[0] for k, v in query.items()}
    board = ident if resource == "boards" else body["board"] if method == "POST" else q.get("board")
    if method != "GET" and (not isinstance(board, str) or not board):
        raise ValueError()
    rows = db.execute("""
        SELECT b.*, CASE WHEN b.owner=? THEN 'owner' ELSE m.role END AS role
        FROM boards b LEFT JOIN members m ON m.board=b.id AND m.name=? AND m.role IN ('editor','viewer')
        WHERE (b.owner=? OR m.name IS NOT NULL) AND (? IS NULL OR b.id=?) ORDER BY b.rowid
    """, (name, name, name, board, board)).fetchall()
    if board and not rows:
        return missing
    if resource == "boards" and not ident:
        return 200, [{"id": r["id"], "title": json.loads(r["content"])["title"], "role": r["role"]} for r in rows]
    if listing:
        start = day(q["dueFrom"]) if "dueFrom" in q else ""
        end = day(q["dueTo"]) if "dueTo" in q else "9999-12-31"
        if start > end or q.get("done", "false") not in ("true", "false"):
            raise ValueError()
        result = []
        for row in rows:
            for card in board_snapshot(db, row)["content"]["cards"]:
                due = card.get("due", "")
                if ("dueFrom" in q or "dueTo" in q) and not (due and start <= due <= end):
                    continue
                if "done" in q and bool(card.get("done")) != (q["done"] == "true"):
                    continue
                if "assignee" in q and q["assignee"] not in card["assignees"]:
                    continue
                result.append(dict(card, board=row["id"]))
        return 200, result
    row = rows[0]
    snapshot = board_snapshot(db, row)
    content = snapshot["content"]
    if resource == "boards":
        return 200, {"id": board, "role": row["role"], "revision": row["revision"], "content": content,
                     "assignees": snapshot.get("assignees", [])}
    if row["role"] not in ("owner", "editor"):
        return 403, {"error": "Доска доступна только для чтения"}
    cards = content["cards"]
    if method == "POST":
        body.pop("board")
        card = {"id": str(uuid4()), "description": "", "assignees": [], "due": "", "subtasks": [],
                "lane": content["lanes"][0]["id"]}
        cards.append(card)
    else:
        card = next((c for c in cards if c["id"] == ident), None)
        if not card:
            return missing
    if method == "DELETE":
        if not card.get("done"):
            return 409, {"error": "Удалить можно только завершённую карточку"}
        cards.remove(card)
    else:
        if not body or body.keys() - {"title", "column", "lane", "description", "assignees", "due", "priority", "subtasks"}:
            raise ValueError()
        if "due" in body and body["due"] != "":
            day(body["due"])
        previous = card.copy()
        card.update(body)
        if not valid_board(content) or set(card["assignees"]) - set(snapshot["assignees"]) - set(previous["assignees"]):
            raise ValueError()
        card["done"] = any(c.get("completed") and c["id"] == card["column"] for c in content["columns"])
    encoded = json.dumps(content, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(encoded.encode()) > 745000:
        raise ValueError()
    db.execute("UPDATE boards SET content=?,revision=revision+1 WHERE id=?", (encoded, board))
    if method == "DELETE":
        db.execute("DELETE FROM comments WHERE board=? AND card=?", (board, ident))
        notifications.remove_card(db, board, ident)
        return 200, {"ok": True}
    notifications.emit(db, board, card, token["account"], now, previous=previous if method == "PATCH" else None)
    result = dict(card, board=board) if "read" in token["scopes"].split() else {"id": card["id"], "board": board}
    return (201 if method == "POST" else 200), result
