"""Loopback-only Keycloak pilot with two independent kanban instances."""
import hashlib
import json
import os
import secrets
import subprocess
import sys
import time
import uuid
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from authlib.integrations.base_client.errors import OAuthError
from authlib.oauth2.base import OAuth2Error
from joserfc.errors import JoseError
from requests import RequestException

from oidc import OIDC

ROOT = Path(__file__).resolve().parents[1]
PILOT = ROOT / "deploy" / "local" / "sso"
ISSUER = "http://127.0.0.1:18800/realms/endls-pilot"
APPS = {"board": "http://127.0.0.1:18801", "second": "http://localhost:18802"}


def serve(name):
    settings = json.loads((PILOT / "settings.json").read_text(encoding="utf-8"))
    os.environ["BOARD_DATA"] = str(PILOT / name)
    sys.path.insert(0, str(ROOT))
    import server

    site = APPS[name]
    port = urlsplit(site).port
    oidc = OIDC(ISSUER, name, settings["clients"][name], site + "/sso/callback")
    server.initialize()
    account = "pilot"
    with server.database() as db:
        db.execute("BEGIN IMMEDIATE")
        if not server.user_exists(db, account):
            server.insert_user(db, account, secrets.token_urlsafe(32))
        account_id = db.execute("SELECT account_id FROM users WHERE name=?", (account,)).fetchone()[0]

    class PilotHandler(server.Handler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            if self.headers.get("Host") != urlsplit(site).netloc:
                return self.reply(403, {"error": "Недопустимый адрес стенда"})
            url = urlsplit(self.path)
            if url.path == "/":
                page = (server.ROOT / "web" / "index.html").read_bytes()
                page = page.replace(
                    b'<a id="sso-login"',
                    '<a href="/sso/login">Войти через Endls</a><a id="sso-login"'.encode(),
                )
                return self.send_data(200, page, "text/html; charset=utf-8")
            if self.command != "GET" or url.path not in {"/sso/login", "/sso/callback"}:
                return super().do_GET()
            try:
                if url.path == "/sso/login":
                    location, browser = oidc.begin()
                    cookie = f"sso_attempt={browser}; Path=/sso; HttpOnly; SameSite=Lax; Max-Age=300"
                else:
                    query = parse_qs(url.query)
                    browser = SimpleCookie(self.headers.get("Cookie", ""))["sso_attempt"].value
                    identity = oidc.finish(query["state"][0], browser, query["code"][0])
                    if identity != (ISSUER, settings["subject"]):
                        return self.reply(403, {"error": "Нет доступа к стенду"})
                    token = secrets.token_urlsafe(32)
                    now = int(time.time())
                    with server.database() as db:
                        db.execute("BEGIN IMMEDIATE")
                        user = db.execute("SELECT name FROM users WHERE account_id=? AND active=1",
                                          (account_id,)).fetchone()
                        if not user:
                            return self.reply(403, {"error": "Нет доступа к стенду"})
                        db.execute("DELETE FROM sessions WHERE expires<? OR token=?", (now, self.token()))
                        db.execute("INSERT INTO sessions VALUES (?,?,?)", (
                            hashlib.sha256(token.encode()).hexdigest(), user["name"], now + 3600,
                        ))
                    location = "/"
                    cookie = f"board_session={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600"
                return self.send_data(303, b"", "text/plain", {"Location": location, "Set-Cookie": cookie})
            except (RequestException, OAuthError, OAuth2Error, JoseError, ValueError, KeyError) as error:
                print("OIDC login failed:", type(error).__name__, file=sys.stderr, flush=True)
                return self.reply(400, {"error": "Вход не завершён. Открой доску и попробуй снова."})

        do_POST = do_PUT = do_GET

    server.ThreadingHTTPServer(("127.0.0.1", port), PilotHandler).serve_forever()


def configure():
    PILOT.mkdir(parents=True, exist_ok=True)
    path = PILOT / "settings.json"
    if path.exists():
        return
    settings = {
        "subject": str(uuid.uuid4()),
        "password": secrets.token_urlsafe(18),
        "clients": {name: secrets.token_urlsafe(32) for name in APPS},
    }
    realm = {
        "realm": "endls-pilot", "enabled": True, "sslRequired": "none",
        "registrationAllowed": False,
        "users": [{
            "id": settings["subject"], "username": "pilot", "enabled": True,
            "firstName": "Pilot", "lastName": "User", "email": "pilot@example.invalid",
            "credentials": [{"type": "password", "value": settings["password"], "temporary": False}],
        }],
        "clients": [{
            "clientId": name, "secret": settings["clients"][name],
            "enabled": True, "publicClient": False, "protocol": "openid-connect",
            "standardFlowEnabled": True, "directAccessGrantsEnabled": False,
            "redirectUris": [site + "/sso/callback"],
            "attributes": {"pkce.code.challenge.method": "S256"},
        } for name, site in APPS.items()],
    }
    (PILOT / "realm.json").write_text(json.dumps(realm), encoding="utf-8")
    path.write_text(json.dumps(settings), encoding="utf-8")
    (PILOT / "login.txt").write_text("pilot\n" + settings["password"] + "\n", encoding="utf-8")


def run():
    local = PILOT.parent
    keycloak = local / "keycloak-26.8.4"
    java = next(local.glob("jdk-25*/bin/java.exe")).parent.parent
    configure()
    env = dict(os.environ, JAVA_HOME=str(java), PYTHONPATH=str(local / "sso-libs"))
    command = [
        str(java / "bin" / "java.exe"), "-Dkc.home.dir=" + str(keycloak),
        "--enable-native-access=ALL-UNNAMED", "--add-opens=java.base/java.lang=ALL-UNNAMED",
        "-jar", str(keycloak / "lib" / "quarkus-run.jar"), "start-dev",
        "--http-host=127.0.0.1", "--http-port=18800",
        "--hostname=http://127.0.0.1:18800", "--import-realm",
    ]
    import_dir = keycloak / "data" / "import"
    import_dir.mkdir(parents=True, exist_ok=True)
    (import_dir / "endls-pilot-realm.json").write_bytes((PILOT / "realm.json").read_bytes())
    with (PILOT / "server.log").open("w", encoding="utf-8") as log:
        processes = []
        try:
            processes.append(subprocess.Popen(command, env=env, stdout=log, stderr=log))
            for name in APPS:
                processes.append(subprocess.Popen(
                    [sys.executable, __file__, name], env=env, stdout=log, stderr=log,
                ))
            while True:
                if processes[0].poll() == 10:
                    processes[0] = subprocess.Popen(
                        [command[0], "-Dkc.config.built=true", *command[1:]], env=env, stdout=log, stderr=log,
                    )
                if any(process.poll() is not None for process in processes):
                    break
                time.sleep(1)
            raise SystemExit("Pilot process exited. See deploy/local/sso/server.log")
        finally:
            for process in processes:
                if process.poll() is None:
                    process.terminate()
            for process in processes:
                process.wait(timeout=10)


if __name__ == "__main__":
    if len(sys.argv) == 2:
        serve(sys.argv[1])
    else:
        run()
