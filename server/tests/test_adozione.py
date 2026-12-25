"""Adottare un server: cartelle con video proposte, QR del PC che entra da solo,
chiave TMDB comune. Avvio (da server/): python -m unittest tests.test_adozione"""
import asyncio
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def video(path, size=app.SUGGEST_MIN):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        f.truncate(size)


class Cartelle(unittest.TestCase):
    def setUp(self):
        self.host = Path(tempfile.mkdtemp())
        d = self.host / "d"
        video(d / "Video" / "Film" / "Il Padrino (1972)" / "Il Padrino (1972).mkv")
        video(d / "Video" / "Film" / "Alien (1979).mkv")
        video(d / "Video" / "Serie TV" / "Lost" / "Lost.S01E01.mkv")
        video(d / "Video" / "Serie TV" / "Lost" / "Lost.S01E02.mkv")
        video(d / "Video" / "Serie TV" / "Dark 1x01.mkv")
        video(d / "Roba" / "a.mp4")
        video(d / "Roba" / "b.mp4")
        video(d / "Roba" / "clip.mp4", 1000)          # troppo piccolo
        video(d / "Windows" / "x.mkv")                # cartella di sistema
        video(d / "Windows" / "y.mkv")
        video(self.host / "c" / "Users" / "anna" / "Videos" / "uno.mkv")
        video(self.host / "c" / "Users" / "anna" / "Videos" / "due.mkv")
        video(self.host / "c" / "Solo" / "uno.mkv")   # un solo video: no
        self.p = [mock.patch.object(app, "HOST_ROOT", self.host),
                  mock.patch.dict(app.config, {"libraries": []})]
        for p in self.p:
            p.start()

    def tearDown(self):
        for p in self.p:
            p.stop()

    def test_proposte(self):
        res = app.suggest_folders()
        got = {f["path"][len(str(self.host)):]: (f["count"], f["kind"], f["name"]) for f in res["folders"]}
        self.assertEqual(got, {
            "/d/Video/Film": (2, "movies", "Film"),
            "/d/Video/Serie TV": (3, "shows", "Serie TV"),
            "/d/Roba": (2, "movies", "Film"),
            "/c/Users/anna/Videos": (2, "movies", "Videos"),
        })

    def test_gia_in_raccolta(self):
        app.config["libraries"] = [{"id": 1, "name": "Film", "folders": [str(self.host / "d" / "Video" / "Film")]}]
        paths = [f["path"] for f in app.suggest_folders()["folders"]]
        self.assertNotIn(str(self.host / "d" / "Video" / "Film"), paths)
        self.assertIn(str(self.host / "d" / "Video" / "Serie TV"), paths)


class QrDelPc(unittest.TestCase):
    PC = "ab" * 16

    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        con.execute("DELETE FROM users")
        con.execute("DELETE FROM user_sessions")
        con.commit()
        con.close()
        app.set_server_cred(None)
        app.claim_pcs.clear()
        app.claim_welcome.clear()
        app.claim_state.update(code="", poll="", exp=0.0)

    def call(self, pc):
        return asyncio.run(app.claim_screen(pc))

    def test_qr_poi_entra_solo_quel_browser(self):
        with mock.patch.object(app, "auth_on", return_value=True), \
             mock.patch.object(app.accounts, "cloud_url", return_value="https://servizio.example"), \
             mock.patch.object(app, "claim_start", return_value={"code": "ABCD2345", "exp": time.time() + 900}):
            r = self.call(self.PC)
        self.assertFalse(r["claimed"])
        self.assertEqual(r["url"], "https://servizio.example/#/collega/ABCD2345/" + self.PC)
        self.assertIn(self.PC, app.claim_pcs)
        # Il proprietario conferma dal telefono: il servizio rimanda il segno del browser
        app.claim_state.update(code="ABCD2345", poll="p" * 64, exp=time.time() + 900)
        done = {"status": "done", "credential": "s_1234abcd_" + "0" * 64, "sid": "1234abcd", "name": "Studio",
                "owner": {"id": 7, "username": "anna"}, "pc": self.PC}
        with mock.patch.object(app.accounts, "call", return_value=done), \
             mock.patch.object(app, "sync_soon"), mock.patch.object(app, "tmdb_shared_refresh"):
            self.assertTrue(app.claim_poll())
        with mock.patch.object(app, "auth_on", return_value=True):
            other = self.call("cd" * 16)                 # un altro browser: niente
            self.assertNotIn("entered", other)
            resp = self.call(self.PC)
            self.assertIn("bp_session=", resp.headers.get("set-cookie", ""))
            again = self.call(self.PC)                   # la risposta si era persa: per un minuto entra ancora
            self.assertIn("bp_session=", again.headers.get("set-cookie", ""))
            app.claim_welcome[self.PC] -= 60
            self.assertNotIn("entered", self.call(self.PC))
            self.assertEqual(list(app.claim_welcome), [self.PC])        # chi non ha mostrato il QR non resta in memoria
        con = app.db(raw=True)
        owner = con.execute("SELECT name, cloud_id FROM users").fetchall()
        con.close()
        self.assertEqual([(r["name"], r["cloud_id"]) for r in owner], [("anna", 7)])

    def test_segno_storto(self):
        with self.assertRaises(app.HTTPException):
            self.call("zz")


class TmdbComune(unittest.TestCase):
    def test_chiave_comune_dopo_la_propria(self):
        with mock.patch.dict(app.config, {"tmdb_shared": "f" * 32}, clear=False), \
             mock.patch.object(app, "any_user_setting", return_value=""), \
             mock.patch.dict(os.environ, {"TMDB_API_KEY": ""}):
            app.config.pop("tmdb_key", None)
            self.assertEqual(app.tmdb_key(), "f" * 32)
            self.assertTrue(app.tmdb_shared_only())
            app.config["tmdb_key"] = "a" * 32
            self.assertEqual(app.tmdb_key(), "a" * 32)
            self.assertFalse(app.tmdb_shared_only())
            app.config.pop("tmdb_key", None)

    def test_aggiorna_dal_servizio(self):
        with mock.patch.object(app, "server_cred", return_value={"secret": "s_x"}), \
             mock.patch.object(app.accounts, "call", return_value={"key": "e" * 32}), \
             mock.patch.object(app, "save_config"), mock.patch.object(app, "scan_async") as scan:
            app.config.pop("tmdb_shared", None)
            app.tmdb_shared_refresh()
            self.assertEqual(app.config.get("tmdb_shared"), "e" * 32)
            scan.assert_called_once()
        app.config.pop("tmdb_shared", None)


if __name__ == "__main__":
    unittest.main()
