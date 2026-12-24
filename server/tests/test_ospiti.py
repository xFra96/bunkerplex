"""Chi guarda soltanto (l'ospite di un server condiviso, chi entra da casa senza Internet)
puo' fare le cose che servono per guardare; tutto il resto e' del proprietario."""
import asyncio
import json
import os
import re
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

PROPRIETARIO = {"id": 1, "admin": True}
OSPITE = {"id": 5, "guest": True, "libs": []}
IN_CASA = {"id": 6, "home": True}

GUARDARE = [
    ("GET", "/api/home"), ("GET", "/api/libraries"), ("GET", "/api/libraries/3/items"), ("GET", "/api/items/12"),
    ("GET", "/api/play/12"), ("HEAD", "/api/stream/12"), ("GET", "/api/transcode/12"), ("GET", "/api/keyframe/12"), ("GET", "/api/tracks/12"),
    ("GET", "/api/subs/12/0"), ("GET", "/api/esubs/12/2"), ("GET", "/api/subs-online/12"), ("POST", "/api/subs-online/12"),
    ("GET", "/api/image/a.jpg"), ("GET", "/api/thumb/12"), ("GET", "/api/frame/12"), ("GET", "/api/marks/12"),
    ("GET", "/api/bwtest"), ("GET", "/api/me/prefs"), ("POST", "/api/me/prefs"), ("GET", "/api/notices"),
    ("POST", "/api/notices/read"), ("GET", "/api/profiles"), ("POST", "/api/profiles/select"), ("POST", "/api/access/media"),
    ("POST", "/api/progress/12"), ("POST", "/api/watched/12"), ("POST", "/api/shows/4/watched"), ("POST", "/api/fav"),
    ("POST", "/api/playlog/12"), ("POST", "/api/cast/phone"), ("POST", "/api/cast/app/poll"),
]
DEL_PROPRIETARIO = [
    ("GET", "/api/browse"), ("POST", "/api/libraries"), ("DELETE", "/api/libraries/3"), ("POST", "/api/libraries/3/folders"),
    ("POST", "/api/scan"), ("POST", "/api/settings"), ("GET", "/api/tmdb/search"), ("POST", "/api/match"),
    ("GET", "/api/posters"), ("POST", "/api/poster"), ("POST", "/api/refresh"), ("GET", "/api/duplicates"),
    ("POST", "/api/duplicates/trash"), ("GET", "/api/tv"), ("POST", "/api/tv/scan"), ("GET", "/api/network"),
    ("GET", "/api/public"), ("POST", "/api/sharing"), ("GET", "/api/update"), ("POST", "/api/update/install"),
    ("GET", "/api/server/users"), ("DELETE", "/api/server/users/2"), ("GET", "/api/backup"), ("GET", "/api/playlog"), ("POST", "/api/server/release"),
]


def chiama(user, method, path):
    """La risposta del cancello: 200 se la richiesta arriva all'app."""
    out = {}

    async def dentro(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"{}"})

    async def send(m):
        if m["type"] == "http.response.start":
            out["status"] = m["status"]
        else:
            out["body"] = json.loads(m["body"])
    scope = {"type": "http", "method": method, "path": path, "headers": [],
             "server": ("192.168.1.2", 32500), "client": ("192.168.1.20", 5000)}
    with mock.patch.object(app, "session_user", return_value=user), mock.patch.object(app, "DATA_PROBLEM", ""):
        asyncio.run(app.AuthGate(dentro)(scope, None, send))
    return out


class SoloGuardare(unittest.TestCase):
    def test_guardare(self):
        for user in (OSPITE, IN_CASA, PROPRIETARIO):
            for method, path in GUARDARE:
                with self.subTest(method=method, path=path, user=user["id"]):
                    self.assertEqual(chiama(user, method, path)["status"], 200)

    def test_il_resto_e_del_proprietario(self):
        for method, path in DEL_PROPRIETARIO:
            with self.subTest(method=method, path=path):
                self.assertEqual(chiama(PROPRIETARIO, method, path)["status"], 200)
                for user in (OSPITE, IN_CASA):
                    r = chiama(user, method, path)
                    self.assertEqual(r["status"], 403)
                    # non e' un ingresso scaduto: l'app resta dov'e'
                    self.assertIs(r["body"]["login"], False)

    def test_una_rotta_nuova_nasce_chiusa(self):
        self.assertEqual(chiama(OSPITE, "GET", "/api/qualcosa-di-nuovo")["status"], 403)
        self.assertEqual(chiama(OSPITE, "PUT", "/api/me/prefs")["status"], 403)

    def test_chi_non_e_entrato(self):
        self.assertEqual(chiama(None, "GET", "/api/home")["status"], 401)
        self.assertEqual(chiama(None, "GET", "/api/info")["status"], 200)

    def test_ogni_permesso_corrisponde_a_una_rotta(self):
        """Una voce rimasta nell'elenco dopo che la rotta e' sparita non serve a nessuno."""
        rotte = {(m, re.sub(r"\{[^}]+\}", "12", r.path)) for r in app.app.routes
                 for m in (getattr(r, "methods", None) or ())}
        for elenco, metodo in ((app.WATCH_GET, "GET"), (app.WATCH_POST, "POST")):
            self.assertTrue(any(m == metodo and elenco.fullmatch(p) for m, p in rotte))
            interno = elenco.pattern[len("/api/(?:"):-1]
            for voce in re.split(r"\|(?![^()]*\))", interno):
                with self.subTest(voce=voce):
                    uno = re.compile("/api/(?:" + voce + ")")
                    self.assertTrue(any(m == metodo and uno.fullmatch(p) for m, p in rotte), voce)


class Ingresso(unittest.TestCase):
    def test_chi_non_e_il_proprietario_entra_da_ospite(self):
        anna = {"id": 1, "cloud_id": 7, "name": "Anna"}
        for proprietario, account, ospite in ((anna, 7, False), (anna, 8, True),
                                              (None, 8, False)):      # il primo che entra e' il proprietario
            with mock.patch.object(app, "db"), mock.patch.object(app, "owner_row", return_value=proprietario):
                self.assertIs(app.is_guest({"id": account}), ospite)


class Cartelle(unittest.TestCase):
    def test_l_ospite_non_vede_le_cartelle(self):
        app.init_db()
        raccolta = {"id": 3, "name": "Film", "kind": "movies", "folders": ["/media/film"]}
        with mock.patch.object(app, "get_libraries", return_value=[raccolta]):
            tok = app.CURRENT.set(dict(OSPITE, libs=[3]))
            self.addCleanup(app.CURRENT.reset, tok)
            with mock.patch.object(app, "folder_state", side_effect=AssertionError("non serve guardare i dischi")):
                self.assertEqual([x["folders"] for x in app.libraries_list()], [[]])

    def test_l_ospite_non_sa_niente_del_pc(self):
        app.init_db()
        privato = ("message", "devices_full", "tmdb_hint", "subs_user")
        with mock.patch.dict(app.state, {"message": "Leggo E:\\Film..."}), mock.patch.dict(app.tailnet, {"limit": 4}), \
                mock.patch.object(app, "tmdb_key", return_value="chiave-1234"), mock.patch.object(app, "os_conf", return_value={"user": "mario", "key": "k"}), \
                mock.patch.object(app, "server_owner", return_value=1):
            for user, vede in ((PROPRIETARIO, True), (OSPITE, False), (IN_CASA, False)):
                tok = app.CURRENT.set(dict(user, libs=[]))
                self.addCleanup(app.CURRENT.reset, tok)
                stato = app.info()
                self.assertEqual([bool(stato[k]) for k in privato], [vede] * len(privato), user)


class IndirizzoPubblico(unittest.TestCase):
    def test_apre_l_app_con_questo_server_scelto(self):
        with mock.patch.dict(app.public, {"url": "https://pc.esempio.ts.net", "on": False}), \
                mock.patch.object(app.accounts, "cloud_url", return_value="https://app.esempio"), \
                mock.patch.object(app, "pc_id", return_value="abc123"):
            s = app.public_state()
        # L'indirizzo c'e' anche quando non e' acceso: si accende da solo quando qualcuno apre
        self.assertEqual((s["url"], s["on"]), ("https://app.esempio/#/apri/abc123", True))

    def test_non_ancora_pronto(self):
        with mock.patch.dict(app.public, {"url": "", "on": False}):
            s = app.public_state()
        self.assertEqual((s["url"], s["on"]), ("", False))


if __name__ == "__main__":
    unittest.main()
