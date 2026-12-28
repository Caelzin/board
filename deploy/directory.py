import json
import time
from threading import Lock
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen


class DirectoryUnavailable(Exception):
    pass


class EndlsDirectory:
    def __init__(self, base, realm, client_id, secret, frontend=None):
        realm = quote(realm, safe="")
        self.users = f"{base.rstrip('/')}/admin/realms/{realm}/users"
        self.token_url = f"{base.rstrip('/')}/realms/{realm}/protocol/openid-connect/token"
        self.credentials = urlencode({
            "grant_type": "client_credentials", "client_id": client_id, "client_secret": secret,
        }).encode()
        self.forwarded = {}
        if frontend:
            origin = urlsplit(frontend)
            self.forwarded = {
                "Host": origin.netloc, "X-Forwarded-Host": origin.netloc,
                "X-Forwarded-Proto": origin.scheme,
                "X-Forwarded-Port": str(origin.port or (443 if origin.scheme == "https" else 80)),
            }
        self.lock = Lock()
        self.token = ""
        self.expires = 0

    def request(self, url, data=None, headers=None, missing_ok=False):
        try:
            with urlopen(Request(url, data=data, headers={**self.forwarded, **(headers or {})}), timeout=2) as response:
                return json.load(response)
        except HTTPError as error:
            if missing_ok and error.code == 404:
                return None
            raise DirectoryUnavailable from error
        except (URLError, OSError, ValueError) as error:
            raise DirectoryUnavailable from error

    def authorization(self):
        with self.lock:
            if time.monotonic() >= self.expires:
                data = self.request(self.token_url, self.credentials)
                self.token = data["access_token"]
                self.expires = time.monotonic() + max(0, data["expires_in"] - 10)
            return {"Authorization": "Bearer " + self.token}

    @staticmethod
    def person(user):
        if not user or not user.get("enabled") or user["username"].startswith("service-account-"):
            return None
        return {
            "id": user["id"], "name": user["username"],
            "displayName": " ".join(filter(None, (user.get("firstName"), user.get("lastName")))),
        }

    def search(self, query):
        users = self.request(self.users + "?" + urlencode({"search": query, "max": 15}),
                             headers=self.authorization())
        return [person for user in users if (person := self.person(user))]

    def resolve(self, subject):
        return self.person(self.request(self.users + "/" + quote(subject, safe=""),
                                        headers=self.authorization(), missing_ok=True))
