"""Server-side OIDC login for a single web application."""
import secrets
import time
from threading import Lock
from urllib.parse import urlsplit

import requests
from authlib.integrations.requests_client import OAuth2Session
from authlib.integrations.base_client.errors import OAuthError
from authlib.oauth2.base import OAuth2Error
from authlib.oidc.core import CodeIDToken
from joserfc import jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet

OIDC_ERRORS = (requests.RequestException, OAuthError, OAuth2Error, JoseError, ValueError, KeyError)


class OIDC:
    def __init__(self, issuer, client_id, secret, callback):
        for value in (issuer, callback):
            address = urlsplit(value)
            loopback = address.scheme == "http" and address.hostname in {"127.0.0.1", "localhost"}
            if not address.hostname or address.username or address.password or address.fragment or address.query:
                raise ValueError("Invalid OIDC address")
            if address.scheme != "https" and not loopback:
                raise ValueError("OIDC requires HTTPS outside loopback")
        self.issuer = issuer
        self.client_id = client_id
        self.secret = secret
        self.callback = callback
        self.pending = {}
        self.lock = Lock()

    def attempt_cookie(self, browser):
        secure = "; Secure" if self.callback.startswith("https:") else ""
        return f"board_sso={browser}; Path=/sso; HttpOnly; SameSite=Lax; Max-Age=300" + secure

    def client(self):
        return OAuth2Session(
            self.client_id, self.secret, scope="openid profile",
            redirect_uri=self.callback, code_challenge_method="S256",
        )

    def metadata(self):
        response = requests.get(
            self.issuer + "/.well-known/openid-configuration",
            timeout=5, allow_redirects=False,
        )
        response.raise_for_status()
        metadata = response.json()
        if metadata["issuer"] != self.issuer:
            raise ValueError("Unexpected OIDC issuer")
        origin = urlsplit(self.issuer)
        for field in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            endpoint = urlsplit(metadata[field])
            if (endpoint.scheme, endpoint.netloc) != (origin.scheme, origin.netloc):
                raise ValueError("Unexpected OIDC endpoint origin")
        return metadata

    def begin(self, *, intent="login", login_hint=None, force_login=False, context=None):
        verifier, nonce, browser = (secrets.token_urlsafe(32) for _ in range(3))
        options = {"prompt": "login"} if intent == "link" or force_login else {}
        if login_hint:
            options["login_hint"] = login_hint
        if force_login and context:
            options["state"] = context[0] + "." + secrets.token_urlsafe(24)
        with self.client() as client:
            url, state = client.create_authorization_url(
                self.metadata()["authorization_endpoint"],
                code_verifier=verifier, nonce=nonce, **options,
            )
        now = time.monotonic()
        with self.lock:
            self.pending = {key: value for key, value in self.pending.items() if value[0] > now}
            if len(self.pending) >= 1024:
                raise ValueError("Too many pending logins")
            self.pending[state] = (now + 300, browser, verifier, nonce, intent, context)
        return url, browser

    def finish(self, state, browser, code, *, include_intent=False):
        with self.lock:
            attempt = self.pending.get(state)
            if not attempt or attempt[0] <= time.monotonic() or attempt[1] != browser:
                raise ValueError("Invalid login attempt")
            _, _, verifier, nonce, intent, context = self.pending.pop(state)
        metadata = self.metadata()
        with self.client() as client:
            token = client.fetch_token(
                metadata["token_endpoint"], code=code, code_verifier=verifier,
                timeout=5, allow_redirects=False,
            )
        response = requests.get(metadata["jwks_uri"], timeout=5, allow_redirects=False)
        response.raise_for_status()
        decoded = jwt.decode(token["id_token"], KeySet.import_key_set(response.json()), algorithms=["RS256"])
        claims = CodeIDToken(
            decoded.claims, decoded.header,
            options={"iss": {"essential": True, "value": self.issuer}},
            params={"client_id": self.client_id, "nonce": nonce, "access_token": token["access_token"]},
        )
        claims.validate(leeway=30)
        identity = claims["iss"], claims["sub"]
        return (identity, intent, claims.get("preferred_username"), context) if include_intent else identity
