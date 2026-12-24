"""Chi puo' chiamare cosa: ogni richiesta passa da qui (AuthGate)."""
import asyncio
import hmac
import json
import re
import time

from fastapi import Request

from accounts import CURRENT
from base import DATA_PROBLEM
from utenti import auth_on, media_sign, session_by_id, session_token, session_user, watch_only
from indirizzi import SECURE_PORT
from pubblico import from_internet, public, PUBLIC_IDLE, public_need, PUBLIC_PORT, tailnet_proc
from servizio import access_claims, owner_user
from accesso import home_client

# /api/cast/media/: il video che apre una TV con «Guarda su» (vale solo col biglietto, vedi cast.py)
OPEN_PATHS = ("/api/auth/", "/api/info", "/api/cast/media/", "/api/hls/", "/api/abr/")
# Da Internet, di /api/auth/, chi non e' entrato usa solo il gettone della PWA centrale: nome e password,
# «Chi guarda?», il codice della TV e Google servono in casa
OPEN_OUTSIDE = ("/api/auth/access", "/api/auth/state", "/api/auth/logout")

KEY_PATH = re.compile(r"/k/([0-9a-f]{24}\.\d{10}\.[0-9a-f]{32})(/api/.*)")

# Chi qui guarda soltanto: un ospite (un altro account, su un server condiviso) e chi e'
# entrato da casa senza Internet. Il resto (raccolte, cartelle, schede, TV di casa,
# aggiornamenti) e' di chi gestisce il server. L'elenco dice cio' che si puo': un comando
# nuovo resta chiuso finche' non lo si aggiunge qui.
WATCH_GET = re.compile(
    r"/api/(?:profiles|me/prefs|notices|setup/suggest|libraries(?:/\d+/items)?|home|recs|stasera|mylist|bytmdb|movies"
    r"|(?:collections|shows)(?:/\d+)?|friend/convert|bwtest|subs-online-quota"
    r"|(?:items|play|marks|image|thumb|frame|subs|esubs|subs-online|stream|tracks|transcode|keyframe|cast)/.+)")
WATCH_POST = re.compile(
    r"/api/(?:profiles/(?:select|refresh)|me/prefs|notices/read|access/media|fav|shows/\d+/watched"
    r"|(?:progress|watched|playlog|subs-online|cast)/.+)")


def watch_denied(user, method, path):
    """Perche' chi guarda soltanto non puo' fare questa richiesta ('' = puo')."""
    if not watch_only(user):
        return ""
    allowed = WATCH_GET if method in ("GET", "HEAD") else WATCH_POST if method == "POST" else None
    if allowed and allowed.fullmatch(path):
        return ""
    return ("Senza Internet, entrati da casa, si guarda soltanto: le impostazioni si cambiano quando torna la rete"
            if user.get("home") else "Su questo server sei ospite: puoi guardare, ma le impostazioni sono del proprietario")


def bearer_of(scope):
    for k, v in scope.get("headers") or ():
        if k == b"authorization":
            m = re.fullmatch(r"Bearer\s+([\w-]+\.[\w-]+\.[\w-]+)", v.decode("latin-1").strip())
            return m.group(1) if m else ""
    return ""


def access_user(token):
    """Il proprietario di questo server entrato con un gettone d'accesso (come una
    sessione: stesse raccolte e permessi), o None."""
    c = access_claims(token)
    if not c or c["role"] != "owner" or str(c["own"]) != str(c["sub"]):
        return None
    return owner_user("cloud_id=?", c["own"])


def media_user(key):
    sid, exp, sign = key.split(".")
    if int(exp) < time.time() or not hmac.compare_digest(sign, media_sign(f"{sid}.{exp}")):
        return None
    return session_by_id(sid)


class AuthGate:
    """Le API rispondono a chi e' entrato su questo PC (con o senza
    account, con o senza Internet). Restano aperte: «Chi guarda?» e
    l'accesso e /api/info (ridotta), che serve all'app
    della TV per riconoscere il server e aggiornarsi."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        port = (scope.get("server") or ("", 0))[1]
        if port and port in (PUBLIC_PORT, SECURE_PORT) and (scope["type"] != "http" or not auth_on()):
            # Da Internet solo con gli account (e i loro login): mai il PC aperto a tutti
            await self._reply(send, 403, "Non disponibile")
            return
        if scope["type"] != "http" or DATA_PROBLEM:
            await self.inner(scope, receive, send)
            return
        path = scope["path"]
        keyed = KEY_PATH.fullmatch(path)
        if keyed:
            # La PWA: letture, video e immagini con la chiave nel percorso (vedi media_key).
            # Nel percorso, e non nella domanda, resta anche ai segmenti HLS relativi.
            scope = dict(scope, path=keyed.group(2), raw_path=keyed.group(2).encode())
            path = scope["path"]
        # La porta interna dell'indirizzo pubblico (Funnel) arriva anche lei da 127.0.0.1
        from_funnel = from_internet(scope)
        if tailnet_proc["p"] and not from_funnel and (scope.get("client") or ("",))[0] in ("127.0.0.1", "::1"):
            # Dentro il contenitore nessuno apre la 32500 da 127.0.0.1: chi arriva cosi'
            # viene dalla rete Tailscale, che serve solo all'indirizzo pubblico (Funnel)
            await self._reply(send, 403, "Non disponibile")
            return
        user = session_user(session_token(scope))
        if user is None:
            bearer = bearer_of(scope)
            if bearer:                   # gettone d'accesso del servizio account (vedi access_user)
                user = await asyncio.to_thread(access_user, bearer)
            elif keyed and scope.get("method") in ("GET", "HEAD"):
                user = media_user(keyed.group(1))
        if from_funnel:
            public["seen"] = time.time()         # da Internet si entra
            if user:
                public_need(PUBLIC_IDLE)         # qualcuno lo usa: resta acceso (chi bussa e basta non conta)
        if user and user.get("guest"):
            user["lan"] = home_client(Request(scope))      # in casa niente tetto alla qualita' (vedi guest_cap_height)
        ctx = CURRENT.set(user)
        try:
            if from_funnel and user is None and path.startswith("/api/auth/") and path not in OPEN_OUTSIDE:
                await self._reply(send, 403, "Da fuori casa si entra dall'app BunkerPlex")
                return
            if path.startswith("/api/") and not path.startswith(OPEN_PATHS):
                if user is None:
                    await self._reply(send, 401, "Scegli chi guarda per continuare")
                    return
                denied = watch_denied(user, scope["method"], path)
                if denied:
                    await self._reply(send, 403, denied, login=False)
                    return
            await self.inner(scope, receive, send)
        finally:
            CURRENT.reset(ctx)

    @staticmethod
    async def _reply(send, status, detail, login=True):
        body = json.dumps({"detail": detail, "login": login}).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode()),
                                (b"cache-control", b"no-store")]})
        await send({"type": "http.response.body", "body": body})
