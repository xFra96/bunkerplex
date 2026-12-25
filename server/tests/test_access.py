"""Credenziale del server, presenza e gettoni d'accesso del servizio account.
Avvio (da server/): python -m unittest tests.test_access"""
import asyncio
import base64
import io
import json
import os
import tempfile
import time
import unittest
import urllib.error
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature  # noqa: E402

SID = "1234abcd"
OWNER = 7
CRED = "s_" + SID + "_" + "0" * 64


def b64u(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class Chiave:
    def __init__(self, kid="k1"):
        self.kid = kid
        self.priv = ec.generate_private_key(ec.SECP256R1())
        n = self.priv.public_key().public_numbers()
        self.jwk = {"kty": "EC", "crv": "P-256", "kid": kid, "alg": "ES256",
                    "x": b64u(n.x.to_bytes(32, "big")), "y": b64u(n.y.to_bytes(32, "big"))}

    def token(self, **over):
        now = int(time.time())
        claims = {"iss": "bunkerplex", "sub": str(OWNER), "name": "anna", "sid": SID, "own": OWNER,
                  "role": "owner", "iat": now, "exp": now + 3600, "jti": "abc"}
        claims.update(over)
        head = b64u(json.dumps({"typ": "JWT", "alg": "ES256", "kid": self.kid}).encode())
        body = b64u(json.dumps(claims).encode())
        r, s = decode_dss_signature(self.priv.sign((head + "." + body).encode(), ec.ECDSA(hashes.SHA256())))
        return head + "." + body + "." + b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def prepara():
    app.init_db()
    con = app.db(raw=True)
    con.execute("DELETE FROM users")
    con.execute("INSERT INTO users(name, created, cloud_id, admin, must_change) VALUES('anna', 1, ?, 0, 0)", (OWNER,))
    con.commit()
    con.close()
    app.user_cache.clear()
    with app.config_lock:
        app.config["pc_id"] = SID
    app.set_server_cred({"secret": CRED, "owner": OWNER, "owner_name": "anna"})
    app.access_seen.clear()
    app.access_keys.update(at=0.0, keys={})


class GettoniAccesso(unittest.TestCase):
    def setUp(self):
        prepara()
        self.k = Chiave()
        self.calls = []

        def cloud(method, path, body=None, token=None, timeout=12):
            self.calls.append((method, path))
            if path == "/keys":
                return {"keys": [self.k.jwk]}
            raise AssertionError("chiamata inattesa " + path)
        p = mock.patch.object(app.accounts, "call", side_effect=cloud)
        p.start()
        self.addCleanup(p.stop)

    def test_gettone_buono(self):
        c = app.access_claims(self.k.token())
        self.assertEqual(c["role"], "owner")
        # Il secondo controllo non richiede piu' la chiave
        app.access_claims(self.k.token(jti="x2"))
        self.assertEqual([p for _, p in self.calls], ["/keys"])

    def test_gettoni_da_rifiutare(self):
        self.assertIsNone(app.access_claims(self.k.token(sid="ffffffff")))           # un altro server
        self.assertIsNone(app.access_claims(self.k.token(exp=int(time.time()) - 5)))  # scaduto
        self.assertIsNone(app.access_claims(self.k.token(own=99)))                   # di un altro proprietario
        self.assertIsNone(app.access_claims(self.k.token(iss="altro")))
        self.assertIsNone(app.access_claims(self.k.token(role="admin")))
        altro = Chiave(kid="k1")                                                      # firmato da un'altra chiave
        self.assertIsNone(app.access_claims(altro.token()))
        t = self.k.token()
        h, b, s = t.split(".")
        ritocco = json.loads(base64.urlsafe_b64decode(b + "=="))
        ritocco["role"] = "owner"
        ritocco["sub"] = "8"
        self.assertIsNone(app.access_claims(h + "." + b64u(json.dumps(ritocco).encode()) + "." + s))
        self.assertIsNone(app.access_claims("non.un.gettone"))
        self.assertIsNone(app.access_claims(""))

    def test_proprietario_entra_con_il_gettone(self):
        u = app.access_user(self.k.token())
        self.assertEqual(u["name"], "anna")
        self.assertTrue(u["linked"])
        # Un amico con il gettone non e' il proprietario: niente API complete
        self.assertIsNone(app.access_user(self.k.token(sub="8", role="friend")))

    def entra(self, token):
        async def body(_):
            return {"token": token, "device": "Telefono"}
        with mock.patch.object(app, "read_json", side_effect=body):
            return asyncio.run(app.auth_access(None))

    def test_amico_entra_direttamente_come_ospite(self):
        tok = self.k.token(sub="8", name="bea", role="friend")
        with mock.patch.object(app, "friends_shared", return_value=False):
            with self.assertRaises(app.HTTPException) as e:
                self.entra(tok)
            self.assertEqual(e.exception.status_code, 403)
        with mock.patch.object(app, "friends_shared", return_value=True):
            r = self.entra(tok)
            self.assertTrue(r["session"])
            self.assertEqual(r["user"]["name"], "bea")
            self.assertTrue(r["user"]["guest"])
            u = app.session_user(r["session"])
            self.assertTrue(u["guest"])
            # La chiave dei video arriva con l'ingresso e vale anche per l'ospite
            self.assertTrue(app.media_user(r["media"]["key"])["guest"])
            # Una seconda volta: stesso ospite, niente doppioni
            self.entra(self.k.token(sub="8", name="bea", role="friend", jti="j2"))
        con = app.db(raw=True)
        try:
            self.assertEqual(con.execute("SELECT COUNT(*) FROM users WHERE cloud_id=8").fetchone()[0], 1)
        finally:
            con.close()
        # Il proprietario entra come sempre
        self.assertFalse(self.entra(self.k.token(jti="j3"))["user"]["guest"])

    def test_authgate_con_bearer(self):
        visto = {}

        async def inner(scope, receive, send):
            visto["user"] = app.CURRENT.get()
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        sent = []

        async def send(m):
            sent.append(m)

        def scope(auth):
            h = [(b"authorization", ("Bearer " + auth).encode())] if auth else []
            return {"type": "http", "method": "GET", "path": "/api/home", "headers": h, "server": ("127.0.0.1", 32500),
                    "client": ("192.168.1.9", 5000)}

        gate = app.AuthGate(inner)
        p = mock.patch.object(app, "DATA_PROBLEM", "")      # nei test la cartella dati non ha il segno del disco
        p.start()
        self.addCleanup(p.stop)
        asyncio.run(gate(scope(self.k.token()), None, send))
        self.assertEqual(visto["user"]["name"], "anna")
        visto.clear()
        sent.clear()
        asyncio.run(gate(scope(self.k.token(sid="ffffffff")), None, send))
        self.assertNotIn("user", visto)
        self.assertEqual(sent[0]["status"], 401)


class SenzaPassword(unittest.TestCase):
    """Server collegato con il codice (o password cambiata altrove): qui il gettone dell'account non c'e',
    e tutto quello che riguarda il server va avanti con la sua credenziale."""

    def setUp(self):
        prepara()
        self.uid = app.server_owner()
        self.calls = []

        def cloud(method, path, body=None, token=None, timeout=12):
            self.calls.append((method, path, token))
            return {"key": "tskey-1", "tag": "tag:x"}
        for p in (mock.patch.object(app.accounts, "call", side_effect=cloud), mock.patch.object(app, "sync_soon"),
                  mock.patch.object(app, "DATA_PROBLEM", "")):     # nei test la cartella dati non ha il segno del disco
            p.start()
            self.addCleanup(p.stop)
        t = app.CURRENT.set({"id": self.uid, "name": "anna", "linked": True, "admin": False, "guest": False})
        self.addCleanup(app.CURRENT.reset, t)

    def test_da_fuori_casa_si_apre(self):
        self.assertTrue(app.public_allowed())
        self.assertEqual(app.tailnet_key(), "tskey-1")
        self.assertEqual(self.calls, [("POST", "/tailscale/key", CRED)])
        app.set_server_cred(None)
        self.assertFalse(app.public_allowed())
        with self.assertRaises(app.TailnetError):
            app.tailnet_key()

    def test_si_condivide(self):
        self.assertTrue(app.sharing_set({"on": True})["sharing"])
        self.assertFalse(app.sharing_set({"on": False})["sharing"])
        self.assertFalse(app.sharing_status()["sharing"])

    def test_collegato_col_codice_parla_al_servizio_con_la_credenziale(self):
        me = app.auth_state(mock.Mock(scope={"server": ("127.0.0.1", 32500), "client": ("127.0.0.1", 5000), "headers": []},
                                      headers={}, cookies={}, client=mock.Mock(host="127.0.0.1")))["user"]
        self.assertTrue(me["online"])
        self.assertEqual(app.profile_token(), (self.uid, CRED))
        with self.assertRaises(app.HTTPException) as e:
            app.password_token(self.uid)
        self.assertEqual(e.exception.status_code, 401)


class VerificaDalServizio(unittest.TestCase):
    """Immagine Docker senza cryptography: il gettone lo controlla il servizio account."""

    def setUp(self):
        prepara()
        self.k = Chiave()

    def test_senza_cryptography(self):
        risposte = {}

        def cloud(method, path, body=None, token=None, timeout=12):
            self.assertEqual((path, token), ("/server/verify", CRED))
            if risposte.get("no"):
                raise app.accounts.CloudError(403, "Non siete più amici")
            return {"claims": {"jti": "abc"}}
        with mock.patch.object(app.firme, "ec", None), mock.patch.object(app.accounts, "call", side_effect=cloud):
            self.assertEqual(app.access_claims(self.k.token())["role"], "owner")
            risposte["no"] = True
            self.assertIsNone(app.access_claims(self.k.token(jti="nuovo")))


class Presenza(unittest.TestCase):
    def setUp(self):
        prepara()
        app.set_server_cred(None)
        self.uid = app.server_owner()
        self.calls = []
        self.answers = {}

    def cloud(self, method, path, body=None, token=None, timeout=12):
        self.calls.append((method, path, token))
        a = self.answers.get(path)
        if isinstance(a, list):
            a = a.pop(0)
        if isinstance(a, Exception):
            raise a
        return a if a is not None else {"ok": True}

    def test_prende_la_credenziale_e_manda_la_presenza(self):
        self.answers[f"/servers/{SID}/claim"] = {"credential": CRED, "owner": {"id": OWNER, "username": "anna"}}
        with mock.patch.object(app.accounts, "call", side_effect=self.cloud):
            app.publish_presence(self.uid, "tok-utente")
        self.assertEqual([c[:2] for c in self.calls], [("POST", f"/servers/{SID}/claim"), ("POST", "/server/heartbeat")])
        self.assertEqual(self.calls[0][2], "tok-utente")
        self.assertEqual(self.calls[1][2], CRED)
        self.assertEqual(app.server_cred()["owner"], OWNER)
        # Al giro dopo solo la presenza
        self.calls.clear()
        with mock.patch.object(app.accounts, "call", side_effect=self.cloud):
            app.publish_presence(self.uid, "tok-utente")
        self.assertEqual([c[1] for c in self.calls], ["/server/heartbeat"])

    def test_credenziale_persa_si_riprende(self):
        app.set_server_cred({"secret": "s_" + SID + "_" + "1" * 64, "owner": OWNER})
        self.answers["/server/heartbeat"] = [app.accounts.CloudError(401, "va ripresa"), {"ok": True}]
        self.answers[f"/servers/{SID}/claim"] = {"credential": CRED, "owner": {"id": OWNER, "username": "anna"}}
        with mock.patch.object(app.accounts, "call", side_effect=self.cloud):
            app.publish_presence(self.uid, "tok")
        self.assertEqual([c[1] for c in self.calls], ["/server/heartbeat", f"/servers/{SID}/claim", "/server/heartbeat"])
        self.assertEqual(app.server_cred()["secret"], CRED)

    def test_proprietario_cambiato(self):
        app.set_server_cred({"secret": "s_" + SID + "_" + "2" * 64, "owner": 99})
        self.answers[f"/servers/{SID}/claim"] = {"credential": CRED, "owner": {"id": OWNER, "username": "anna"}}
        with mock.patch.object(app.accounts, "call", side_effect=self.cloud):
            app.publish_presence(self.uid, "tok")
        self.assertEqual([c[1] for c in self.calls], ["/server", f"/servers/{SID}/claim", "/server/heartbeat"])
        self.assertEqual(self.calls[0][0], "DELETE")

    def test_una_risposta_non_del_servizio_non_spegne_la_presenza(self):
        """Un 404 della rete davanti al servizio (una pagina, non il nostro «perche'»): si riprova al giro dopo."""
        def pagina(status, corpo):
            return urllib.error.HTTPError("https://x/server/heartbeat", status, "", {}, io.BytesIO(corpo))
        si = mock.MagicMock()
        si.__enter__.return_value = io.BytesIO(b'{"ok": true}')
        app.set_server_cred({"secret": CRED, "owner": OWNER})
        with mock.patch.object(app.accounts, "cloud_url", return_value="https://x"), \
                mock.patch("urllib.request.urlopen", side_effect=[pagina(404, b"<html>nothing here"), si]) as rete:
            with self.assertRaises(app.accounts.CloudOffline):
                app.publish_presence(self.uid, None)
            app.publish_presence(self.uid, None)
        self.assertEqual(rete.call_count, 2)
        with mock.patch.object(app.accounts, "cloud_url", return_value="https://x"), \
                mock.patch("urllib.request.urlopen", side_effect=pagina(404, b'{"detail": "Non trovato"}')):
            with self.assertRaises(app.accounts.CloudError) as no:
                app.accounts.call("GET", "/x")
        self.assertEqual((no.exception.status, no.exception.detail), (404, "Non trovato"))


class IndirizzoPubblico(unittest.TestCase):
    """Dall'indirizzo pubblico (*.ts.net) l'invito su Android scarica l'APK prima
    dell'accesso: /BunkerPlex.apk passa senza login, le API no."""

    def passa(self, path, porta=0):
        visto = []

        async def inner(scope, receive, send):
            visto.append(scope["path"])
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        sent = []

        async def send(m):
            sent.append(m)

        scope = {"type": "http", "method": "GET", "path": path, "headers": [], "server": ("127.0.0.1", porta or app.PUBLIC_PORT),
                 "client": ("127.0.0.1", 5000)}
        asyncio.run(app.AuthGate(inner)(scope, None, send))
        return bool(visto), sent[0]["status"]

    def setUp(self):
        for p in (mock.patch.object(app, "DATA_PROBLEM", ""), mock.patch.object(app, "auth_on", return_value=True)):
            p.start()
            self.addCleanup(p.stop)

    def test_apk_senza_accesso(self):
        self.assertEqual(self.passa("/BunkerPlex.apk"), (True, 200))
        self.assertEqual(self.passa("/"), (True, 200))
        # La pagina dell'app per Android guarda se il server ha gia' la copia degli APK
        self.assertEqual(self.passa("/api/info"), (True, 200))

    def test_api_chiedono_l_accesso(self):
        self.assertEqual(self.passa("/api/home"), (False, 401))

    def test_da_internet_non_si_entra_con_la_password(self):
        """L'indirizzo pubblico lo trova chiunque: password, codici della TV e «Chi guarda?» restano in casa."""
        for path in ("login", "login/2fa", "setup", "profile", "home", "pair", "pair/ABC234", "google", "reset/start"):
            self.assertEqual(self.passa("/api/auth/" + path), (False, 403), path)
            self.assertEqual(self.passa("/api/auth/" + path, porta=32500), (True, 200), path)
        for path in ("access", "state", "logout"):
            self.assertEqual(self.passa("/api/auth/" + path), (True, 200), path)

    def test_da_internet_nessun_nome(self):
        chiede = mock.Mock(scope={"server": ("127.0.0.1", app.PUBLIC_PORT)})
        with mock.patch.object(app, "CURRENT", mock.Mock(get=lambda: None)):
            stato = app.auth_state(chiede)
        self.assertEqual((stato["user"], stato["profiles"]), (None, []))
        self.assertEqual(set(stato) & {"owner", "pc", "server", "claim"}, set())


if __name__ == "__main__":
    unittest.main()


class AbbinamentoSenzaInternet(unittest.TestCase):
    """La TV entra dal telefono anche quando il PC non raggiunge il servizio account:
    vale l'ultima password usata su questo PC (come /api/auth/login)."""

    def setUp(self):
        prepara()
        ver = app.accounts.verifier("anna", "segreta1")
        con = app.db(raw=True)
        con.execute("UPDATE users SET vsalt='ab', vcheck=? WHERE name='anna'",
                    (app.hashlib.sha256(("ab" + ver).encode()).hexdigest(),))
        con.commit()
        con.close()
        self.code = "ABC234"
        with app.pairs_lock:
            app.pairs[self.code] = {"at": time.time(), "token": None}

    def conferma(self, password):
        async def body(_):
            return {"username": "anna", "password": password}
        with mock.patch.object(app, "read_json", side_effect=body), \
                mock.patch.object(app.accounts, "call", side_effect=app.accounts.CloudOffline()), \
                mock.patch.object(app, "auth_on", return_value=True):
            return asyncio.run(app.auth_pair_finish(self.code, None))

    def test_password_giusta_entra(self):
        self.assertEqual(self.conferma("segreta1")["name"], "anna")
        prima = app.auth_pair_poll(self.code)
        self.assertTrue(json.loads(prima.body)["done"])
        poi = app.auth_pair_poll(self.code)              # la risposta si era persa: arriva la stessa, per un minuto
        self.assertEqual(poi.headers["set-cookie"], prima.headers["set-cookie"])
        app.pairs[self.code]["at"] -= 60
        with self.assertRaises(app.HTTPException):
            app.auth_pair_poll(self.code)

    def test_password_sbagliata_no(self):
        with self.assertRaises(app.HTTPException) as e:
            self.conferma("sbagliata")
        self.assertEqual(e.exception.status_code, 503)


class RispostaPersa(unittest.TestCase):
    """Chi non ha ricevuto la risposta chiede o preme di nuovo: deve andare come la prima volta."""

    def setUp(self):
        prepara()
        con = app.db(raw=True)
        self.anna = con.execute("SELECT * FROM users").fetchone()
        con.close()

    def collega(self, uid):
        async def body(_):
            return {"name": "Studio"}
        tok = app.CURRENT.set({"id": uid, "admin": False, "guest": False, "linked": True})
        try:
            with mock.patch.object(app, "read_json", side_effect=body), mock.patch.object(app, "password_token", return_value="t"):
                return asyncio.run(app.claim_confirm(None))
        finally:
            app.CURRENT.reset(tok)

    def test_il_server_gia_collegato_al_suo_account(self):
        self.assertTrue(self.collega(self.anna["id"])["claimed"])
        with self.assertRaises(app.HTTPException) as e:
            self.collega(self.anna["id"] + 1)
        self.assertEqual(e.exception.status_code, 409)

    def test_entrato_con_google(self):
        app.gflows["f"] = {"at": time.time(), "poll": "p", "kind": "tv"}
        self.addCleanup(app.gflows.pop, "f", None)
        entra = mock.AsyncMock(return_value=(self.anna, "gettone", []))
        with mock.patch.object(app.accounts, "call", return_value={"done": True}), mock.patch.object(app, "complete_login", entra):
            for _ in range(2):
                self.assertIn("gettone", asyncio.run(app.auth_google_poll("f")).headers["set-cookie"])


class IngressoDiCasaSenzaInternet(unittest.TestCase):
    """Senza Internet un dispositivo della rete di casa entra senza password come il
    proprietario; con Internet, da fuori o con l'interruttore spento no. L'ingresso
    finisce quando il servizio torna e non cambia le impostazioni."""

    def setUp(self):
        prepara()
        with app.config_lock:
            app.config.pop("home_offline", None)
        app.cloud_link.update(online=None, at=0.0)

    def chiedi(self, ip="192.168.1.30", cloud=False, rete=False, port=32500):
        req = mock.Mock()
        req.client = mock.Mock(host=ip)
        req.scope = {"server": ("192.168.1.2", port)}

        async def body(_):
            return {"device": "TV"}

        def ping():
            app.mark_cloud(cloud)
            return cloud
        with mock.patch.object(app, "read_json", side_effect=body), \
                mock.patch.object(app, "auth_on", return_value=True), \
                mock.patch.object(app, "cloud_ping", side_effect=ping), \
                mock.patch.object(app, "internet_reachable", return_value=rete):
            return asyncio.run(app.auth_home(req))

    def rifiuta(self, codice, **kw):
        with self.assertRaises(app.HTTPException) as e:
            self.chiedi(**kw)
        self.assertEqual(e.exception.status_code, codice)

    def test_senza_internet_da_casa_entra(self):
        r = self.chiedi()
        data = json.loads(r.body)
        self.assertTrue(data["home"])
        self.assertEqual(data["user"]["name"], "anna")
        token = r.headers["set-cookie"].split(app.SESSION_COOKIE + "=")[1].split(";")[0]
        u = app.session_user(token)
        self.assertTrue(u["home"])
        # Non cambia le impostazioni del server
        tok = app.CURRENT.set(u)
        try:
            with self.assertRaises(app.HTTPException) as e:
                app.manager_only()
            self.assertEqual(e.exception.status_code, 403)
        finally:
            app.CURRENT.reset(tok)
        # Torna Internet: l'ingresso finisce
        app.user_cache.clear()
        app.mark_cloud(True)
        self.assertIsNone(app.session_user(token))

    def test_rifiutato(self):
        self.rifiuta(409, cloud=True)                 # c'e' il servizio: dal telefono
        self.rifiuta(503, rete=True)                  # Internet si', servizio no
        self.rifiuta(403, ip="93.45.12.7")            # non dalla rete di casa
        self.rifiuta(403, ip="100.101.102.103")       # Tailscale non e' casa
        self.rifiuta(403, ip="127.0.0.1", port=app.PUBLIC_PORT or 32502)   # Funnel
        with app.config_lock:
            app.config["home_offline"] = False
        self.rifiuta(403)
