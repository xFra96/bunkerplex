"""Sottotitoli da internet senza chiave: chiavi comuni dal servizio, Subdl + OpenSubtitles.
Avvio (da server/): python -m unittest tests.test_sottotitoli_senza_chiave"""
import io
import json
import os
import tempfile
import unittest
import urllib.parse
import zipfile
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402


class Risposta(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def zip_con(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for n, t in files.items():
            z.writestr(n, t)
    return buf.getvalue()


SRT = "1\n00:00:01,000 --> 00:00:02,000\nCiao\n"
EP = {"kind": "episode", "path": "/x/Serie.S01E02.1080p.WEB.mkv", "season": 1, "episode": 2,
      "title": "Puntata", "year": 2020, "tmdb_id": None, "imdb_id": "", "original_title": None}
SHOW = {"imdb_id": "tt123", "tmdb_id": 9, "title": "La serie", "original_title": "The Show"}


class ChiaviComuni(unittest.TestCase):
    def setUp(self):
        self.old = dict(app.config)
        for k in ("subdl_shared", "os_shared", "opensubtitles"):
            app.config.pop(k, None)

    def tearDown(self):
        app.config.clear()
        app.config.update(self.old)

    def test_chiavi_dal_servizio(self):
        with mock.patch.object(app, "save_config"):
            app.subs_shared_store({"subdl": "abcDEF123456", "opensubtitles": "OSkey12345"})
        self.assertEqual(app.subdl_key(), "abcDEF123456")
        self.assertEqual(app.os_conf()["key"], "OSkey12345")
        self.assertTrue(app.subs_available())
        with mock.patch.object(app, "save_config"):
            app.subs_shared_store({"subdl": "", "opensubtitles": "no spazi!"})
        self.assertFalse(app.subs_available())

    def test_account_proprio_con_chiave_comune(self):
        app.config["os_shared"] = "OSkey12345"
        app.config["opensubtitles"] = {"key": "", "user": "anna", "password": "pw"}
        c = app.os_conf()
        self.assertEqual((c["key"], c["user"]), ("OSkey12345", "anna"))

    def test_tetto_al_giorno_con_la_chiave_comune(self):
        cred = {"sid": "1234abcd", "secret": "s"}
        chiamate = []

        def servizio(method, path, body, token, timeout=0):
            chiamate.append((path, body))
            if len(chiamate) > 1:
                raise app.accounts.CloudError(429, "Hai già scaricato 10 sottotitoli oggi da Subdl")
            return {"left": 9}
        with mock.patch.object(app, "server_cred", return_value=cred), \
                mock.patch.object(app, "cloud_id_of", return_value=42), \
                mock.patch.object(app.accounts, "call", servizio):
            tok = app.CURRENT.set({"id": 1})
            try:
                app.subs_use_shared()
                with self.assertRaises(app.SubsError) as e:
                    app.subs_use_shared()
            finally:
                app.CURRENT.reset(tok)
        self.assertEqual(chiamate[0], ("/server/subs-use", {"user": 42}))
        self.assertIn("10 sottotitoli oggi", str(e.exception))
        # Con una chiave Subdl propria non si conta
        with mock.patch.dict(os.environ, {"SUBDL_API_KEY": "mia"}), mock.patch.object(app.accounts, "call") as c:
            app.subs_use_shared()
            c.assert_not_called()

    def test_subdl_cerca_e_scarica_la_puntata_giusta(self):
        app.config["subdl_shared"] = "abcDEF123456"
        risposta = {"status": True, "subtitles": [
            {"url": "/subtitle/1-2.zip?api_key=segreta", "language": "IT", "release_name": "Serie.S01E02.1080p.WEB",
             "releases": ["Serie.S01E02.1080p.WEB"], "season": 1, "episode": 2, "hi": False},
            {"url": "/subtitle/3-4.zip", "language": "IT", "release_name": "altra", "season": 1, "episode": 5},
            {"url": "/subtitle/5-6.zip", "language": "IT", "release_name": "pack", "season": 1, "full_season": True},
            {"url": "/subtitle/9-9.zip", "language": "IT", "release_name": "Serie.S02.pack", "season": 2, "full_season": True},
            {"url": "/subtitle/8-8.sub", "language": "IT", "release_name": "vecchio formato", "episode": 2},
            {"url": "/subtitle/6-6.zip", "language": "IT", "release_name": "Serie.S01E02.ITA.FORCED", "season": 1, "episode": 2},
            {"url": "/subtitle/7-8.zip", "language": "EN", "release_name": "inglese", "episode": 2}]}
        chiamate = []

        def finto(req, timeout=0):
            chiamate.append(req.full_url)
            return Risposta(json.dumps(risposta).encode())
        with mock.patch.object(app.urllib.request, "urlopen", finto):
            out = app.subdl_search(EP, SHOW, ["it"])
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(chiamate[0]).query)
        self.assertEqual(q["imdb_id"], ["tt123"])
        self.assertEqual((q["type"], q["season_number"], q["episode_number"]), (["tv"], ["1"], ["2"]))
        self.assertEqual(q["languages"], ["IT"])
        self.assertEqual([x["release"] for x in out], ["Serie.S01E02.1080p.WEB", "pack", "Serie.S01E02.ITA.FORCED"])
        self.assertTrue(out[0]["match"])
        self.assertTrue(out[1]["pack"])
        self.assertEqual([x["forced"] for x in out], [False, False, True])
        self.assertGreaterEqual(out[0]["file_id"], app.SUBDL_BASE_ID)
        # Il download va senza la chiave nel link (conta per la casa, non per la chiave comune)
        self.assertEqual(app.subs_refs[out[0]["file_id"]]["url"], "/subtitle/1-2.zip")

        z = zip_con({"Serie.S01E01.srt": "x", "Serie.S01E02.srt": SRT})
        with mock.patch.object(app.urllib.request, "urlopen", lambda req, timeout=0: Risposta(z)):
            raw = app.subs_fetch_subdl(app.subs_refs[out[0]["file_id"]], 2)
        self.assertEqual(raw.decode(), SRT)
        # Pacchetto di stagione: la puntata giusta, non la x264 ne' la 12
        z = zip_con({"Serie.1x01.x264.srt": "x", "Serie.1x12.srt": "y", "Serie.1x02.srt": SRT})
        with mock.patch.object(app.urllib.request, "urlopen", lambda req, timeout=0: Risposta(z)):
            self.assertEqual(app.subs_fetch_subdl({"url": "/subtitle/5-6.zip"}, 2).decode(), SRT)
            with self.assertRaises(app.SubsError):
                app.subs_fetch_subdl({"url": "/subtitle/5-6.zip"}, 7)

    def test_ricerca_unisce_le_fonti_anche_se_una_cade(self):
        app.config["subdl_shared"] = "abcDEF123456"
        app.config["os_shared"] = "OSkey12345"
        a = {"file_id": app.SUBDL_BASE_ID + 1, "lang": "it", "src": "subdl", "release": "a", "forced": False,
             "downloads": 0, "match": False, "hi": False, "machine": False, "trusted": False}

        def rotto(*_):
            raise app.SubsError("OpenSubtitles: limite")
        con = mock.MagicMock()
        with mock.patch.object(app, "db", return_value=con), \
                mock.patch.object(app, "get_item", return_value=dict(EP, show_id=1)), \
                mock.patch.object(app, "get_show", return_value=SHOW), \
                mock.patch.object(app, "subdl_search", lambda *_: [a]), \
                mock.patch.object(app, "subs_quota_all", lambda *_: {}), \
                mock.patch.object(app, "os_search", rotto):
            res = app.subs_online_search(5, "it")
        self.assertTrue(res["ok"])
        self.assertEqual([x["src"] for x in res["results"]], ["subdl"])
        self.assertEqual([(x["name"], x["ok"]) for x in res["sources"]], [("Subdl", True), ("OpenSubtitles", False)])

    def test_dai_piu_scaricati_e_subdl_finito(self):
        app.config["subdl_shared"] = "abcDEF123456"
        app.config["os_shared"] = "OSkey12345"
        base = {"lang": "it", "match": False, "hi": False, "machine": False, "trusted": False, "forced": False}
        sd = [dict(base, file_id=app.SUBDL_BASE_ID + 1, src="subdl", release="sd", downloads=0)]
        os_ = [dict(base, file_id=1, src="opensubtitles", release="poco", downloads=10),
               dict(base, file_id=2, src="opensubtitles", release="tanto", downloads=900),
               dict(base, file_id=3, src="opensubtitles", release="forzati", downloads=5000, forced=True)]
        con = mock.MagicMock()
        quote = {"subdl": {"remaining": 7, "limit": 50, "name": "Subdl"},
                 "opensubtitles": {"remaining": 3, "limit": 5, "name": "OpenSubtitles"}}
        with mock.patch.object(app, "db", return_value=con), \
                mock.patch.object(app, "get_item", return_value=dict(EP, show_id=1)), \
                mock.patch.object(app, "get_show", return_value=SHOW), \
                mock.patch.object(app, "subdl_search", lambda *_: [dict(x) for x in sd]), \
                mock.patch.object(app, "os_search", lambda *_: [dict(x) for x in os_]), \
                mock.patch.object(app, "subs_quota_all", lambda *_: quote):
            res = app.subs_online_search(5, "it")
            self.assertEqual([x["release"] for x in res["results"]], ["tanto", "poco", "sd", "forzati"])
            self.assertEqual({x["src"]: x["remaining"] for x in res["sources"]}, {"subdl": 7, "opensubtitles": 3})
            quote["subdl"]["remaining"] = 0
            res = app.subs_online_search(5, "it")
            self.assertNotIn("subdl", [x["src"] for x in res["results"]])
            self.assertIn("finiti", [x for x in res["sources"] if x["src"] == "subdl"][0]["error"])

    def test_ricerca_vede_l_account_di_chi_chiede(self):
        app.config["subdl_shared"] = "abcDEF123456"
        visto = []

        def cerca(*_):
            visto.append(app.CURRENT.get())
            return []
        con = mock.MagicMock()
        tok = app.CURRENT.set({"id": 42})
        try:
            with mock.patch.object(app, "db", return_value=con), \
                    mock.patch.object(app, "get_item", return_value=dict(EP, show_id=1)), \
                    mock.patch.object(app, "get_show", return_value=SHOW), \
                    mock.patch.object(app, "subdl_search", cerca), \
                    mock.patch.object(app, "user_setting", lambda *_: None), \
                    mock.patch.object(app, "subs_quota_all", lambda *_: {}):
                app.subs_online_search(5, "it")
        finally:
            app.CURRENT.reset(tok)
        self.assertEqual(visto, [{"id": 42}])

    def test_conto_subdl(self):
        app.config["subdl_shared"] = "abcDEF123456"
        me = {"apiAccount": {"downloads": {"today": 3, "limit": 50, "remaining": 47}}}
        with mock.patch.object(app.urllib.request, "urlopen", lambda req, timeout=0: Risposta(json.dumps(me).encode())):
            self.assertEqual(app.subdl_quota(force=True)["remaining"], 47)

    def test_forzati_accanto_ai_completi(self):
        cartella = app.SUBS_DIR / "77"
        cartella.mkdir(parents=True, exist_ok=True)
        for n in ("it.srt", "it.json", "it.forced.srt", "it.forced.json", "en.srt"):
            (cartella / n).write_text("x")
        self.assertEqual(sorted(f.name for f in app.subs_slot_files(cartella, "it")), ["it.json", "it.srt"])
        self.assertEqual(sorted(f.name for f in app.subs_slot_files(cartella, "it.forced")),
                         ["it.forced.json", "it.forced.srt"])


if __name__ == "__main__":
    unittest.main()


class NumeriDeiSottotitoli(unittest.TestCase):
    """TMDB unisce lo speciale di Natale di The Office (3x10): i siti di sottotitoli no,
    quindi «La trattativa» per TMDB e' 3x18, per loro 3x19."""
    TVMAZE = [(3, 10, "2006-12-14"), (3, 11, "2006-12-14"), (3, 18, "2007-03-15"),
              (3, 19, "2007-04-05"), (4, 1, "2007-09-27"), (4, 2, "2007-09-27"),
              (4, 3, "2007-09-27")]
    SHOW = {"imdb_id": "tt0386676"}

    def numeri(self, season, episode, released):
        r = {"season": season, "episode": episode, "released": released}
        with mock.patch.object(app, "tvmaze_episodes", return_value=self.TVMAZE):
            return app.subs_numbers(r, self.SHOW)

    def test_sfasata_di_uno(self):
        self.assertEqual(self.numeri(3, 18, "2007-04-05"), (3, 19))

    def test_gia_giusta(self):
        self.assertEqual(self.numeri(3, 10, "2006-12-14"), (3, 10))
        self.assertEqual(self.numeri(3, 18, "2007-03-15"), (3, 18))

    def test_senza_data_o_troppe_lo_stesso_giorno(self):
        self.assertEqual(self.numeri(3, 18, None), (3, 18))
        self.assertEqual(self.numeri(4, 9, "2007-09-27"), (4, 9))
        self.assertEqual(self.numeri(3, 18, "2001-01-01"), (3, 18))
        self.assertEqual(app.subs_numbers({"season": 3, "episode": 18, "released": "2007-04-05"},
                                          {"imdb_id": ""}), (3, 18))

    def test_pacchetto_subdl_con_numero_giusto(self):
        app.subs_remember(app.SUBDL_BASE_ID + 1, "subdl", "/subtitle/1-2.zip", episode=19)
        self.assertEqual(app.subs_refs[app.SUBDL_BASE_ID + 1]["episode"], 19)
