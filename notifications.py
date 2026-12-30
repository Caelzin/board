"""Personal card subscriptions and the cross-board inbox."""
import json
import re


SCHEMA = """
CREATE TABLE IF NOT EXISTS watches (
    board TEXT, card TEXT, account TEXT, PRIMARY KEY(board,card,account)
);
CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, actor TEXT NOT NULL,
    board TEXT NOT NULL, card TEXT NOT NULL, kind TEXT NOT NULL, created INTEGER NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS inbox_account ON notifications(account,seen,id);
CREATE INDEX IF NOT EXISTS inbox_card ON notifications(board,card);
CREATE TRIGGER IF NOT EXISTS clear_board_inbox AFTER DELETE ON boards BEGIN
    DELETE FROM watches WHERE board=OLD.id;
    DELETE FROM notifications WHERE board=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS clear_member_inbox AFTER UPDATE OF role ON members
WHEN NEW.role='former' BEGIN
    DELETE FROM watches WHERE board=NEW.board AND account=(SELECT account_id FROM users WHERE name=NEW.name);
    DELETE FROM notifications WHERE board=NEW.board AND account=(SELECT account_id FROM users WHERE name=NEW.name);
END;
"""


def remove_card(db, board, card):
    db.execute("DELETE FROM watches WHERE board=? AND card=?", (board, card))
    db.execute("DELETE FROM notifications WHERE board=? AND card=?", (board, card))


def mentions(text):
    return {match.rstrip(".") for match in re.findall(r"(?<![\w.@-])@([\w.@-]+)", text)}


def emit(db, board, card, actor, now, *, previous=None, comment=None, old_comment=None):
    """Choose one event per recipient, giving direct mentions priority."""
    assigned = set(card.get("assignees", []))
    new_assignees = set()
    general = None
    if comment is not None:
        tagged = mentions(comment) - mentions(old_comment or "")
        direct = "commentMention"
        if old_comment is None:
            general = "comment"
    else:
        before = previous or {}
        new_assignees = assigned - set(before.get("assignees", []))
        changed = card.get("description", "") != before.get("description", "")
        tagged = mentions(card.get("description", "")) - mentions(before.get("description", "")) if changed else set()
        direct = "descriptionMention"
        if previous and (before["column"] != card["column"] or bool(before.get("done")) != bool(card.get("done"))):
            general = "status"
        elif previous and changed:
            general = "description"
    if not (general or new_assignees or tagged):
        return
    people = db.execute("""
        SELECT u.name,u.account_id,w.account AS watching
        FROM boards b JOIN users u ON u.name=b.owner OR u.name IN
          (SELECT name FROM members WHERE board=b.id AND role IN ('viewer','editor'))
        LEFT JOIN watches w ON w.board=b.id AND w.card=? AND w.account=u.account_id
        WHERE b.id=? AND u.active=1 AND u.account_id<>?
    """, (card["id"], board, actor))
    for person in people:
        name, recipient, watching = person
        if name in tagged:
            kind = direct
        elif name in new_assignees:
            kind = "assigned"
        elif general and (name in assigned or watching):
            kind = general
        else:
            continue
        key = (recipient, actor, board, card["id"])
        if kind in ("description", "descriptionMention"):
            recent = db.execute("""
                SELECT id,kind FROM notifications WHERE account=? AND actor=? AND board=? AND card=?
                AND kind IN ('description','descriptionMention') AND seen=0 AND created>=?
                ORDER BY id DESC LIMIT 1
            """, (*key, now - 60)).fetchone()
            if recent:
                if recent["kind"] == "descriptionMention":
                    kind = recent["kind"]
                db.execute("DELETE FROM notifications WHERE id=?", (recent["id"],))
        db.execute("INSERT INTO notifications(account,actor,board,card,kind,created) VALUES (?,?,?,?,?,?)",
                   (*key, kind, now))


def watch(db, account, name, method, query, body):
    if query.keys() != {"board", "card"} or any(len(v) != 1 for v in query.values()):
        raise ValueError()
    board, card = query["board"][0], query["card"][0]
    row = db.execute("""
        SELECT content FROM boards WHERE id=? AND (owner=? OR EXISTS
          (SELECT 1 FROM members WHERE board=? AND name=? AND role IN ('viewer','editor')))
    """, (board, name, board, name)).fetchone()
    if not row or not any(c["id"] == card for c in json.loads(row["content"])["cards"]):
        return 404, {"error": "Карточка недоступна"}
    key = board, card, account
    if method == "POST":
        if type(body["watching"]) is not bool:
            raise ValueError()
        if body["watching"]:
            db.execute("INSERT OR IGNORE INTO watches VALUES (?,?,?)", key)
        else:
            db.execute("DELETE FROM watches WHERE board=? AND card=? AND account=?", key)
    elif method != "GET":
        return 405, {"error": "Метод не поддерживается"}
    active = db.execute("SELECT 1 FROM watches WHERE board=? AND card=? AND account=?", key).fetchone()
    return 200, {"watching": bool(active)}


def summary(db, account):
    return dict(db.execute("""
        SELECT count(*) AS unread, max(id) AS latest FROM notifications WHERE account=? AND seen=0
    """, (account,)).fetchone())


def inbox(db, account, method, query, body):
    if method == "DELETE":
        if query.keys() != {"id"} or len(query["id"]) != 1:
            raise ValueError()
        ident = int(query["id"][0])
        if not 0 < ident < 2**63:
            raise ValueError()
        db.execute("DELETE FROM notifications WHERE account=? AND id=?", (account, ident))
        return 200, summary(db, account)
    if method == "POST":
        if body.keys() == {"id"} and type(body["id"]) is int:
            db.execute("UPDATE notifications SET seen=1 WHERE account=? AND id=?", (account, body["id"]))
        elif body.keys() == {"through"} and type(body["through"]) is int:
            db.execute("UPDATE notifications SET seen=1 WHERE account=? AND id<=? AND seen=0", (account, body["through"]))
        else:
            raise ValueError()
        return 200, summary(db, account)
    if method != "GET":
        return 405, {"error": "Метод не поддерживается"}
    if query.keys() - {"before"} or len(query.get("before", [""])) != 1:
        raise ValueError()
    before = int(query.get("before", [2**63 - 1])[0])
    if not 0 < before < 2**63:
        raise ValueError()
    rows = db.execute("""
        SELECT n.id,n.kind,n.board,n.card,n.created,n.seen,COALESCE(NULLIF(u.display_name,''),u.name) AS actor
        FROM notifications n JOIN users u ON u.account_id=n.actor
        WHERE n.account=? AND n.id<? ORDER BY n.id DESC LIMIT 51
    """, (account, before)).fetchall()
    boards = {}
    items = []
    for row in rows[:50]:
        board = row["board"]
        if board not in boards:
            content = json.loads(db.execute("SELECT content FROM boards WHERE id=?", (board,)).fetchone()[0])
            boards[board] = content["title"], {c["id"]: c["title"] for c in content["cards"]}
        title, cards = boards[board]
        items.append(dict(row, seen=bool(row["seen"]), boardTitle=title, cardTitle=cards[row["card"]]))
    return 200, dict(summary(db, account), items=items, more=len(rows) > 50)
