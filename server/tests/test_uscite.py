"""Uscite nuove: episodi andati in onda delle serie delle raccolte e film delle saghe
(usciti o appena annunciati) che sul server non ci sono ancora; un avviso per uscita.
Avvio (da server/): python -m unittest tests.test_uscite"""
import datetime
import json
import os
import tempfile
import time
import unittest
import urllib.error
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

OGGI = datetime.date.today()


def giorno(n):
    return (OGGI - datetime.timedelta(days=n)).isoformat()


def finto_tmdb(path, _key=None, **params):
    if path == "/tv/100":          # in corso: episodio 5 uscito ieri, il 4 c'e' gia'
        return {"name": "Serie", "status": "Returning Series",
                "last_episode_to_air": {"season_number": 2, "episode_number": 5, "air_date": giorno(1)}}
    if path == "/tv/100/season/2":
        return {"episodes": [{"episode_number": n, "name": f"Puntata {n}", "air_date": giorno(29 - 7 * n)}
                             for n in range(1, 5)] + [{"episode_number": 5, "name": "Il ritorno", "air_date": giorno(1)}]}
    if path == "/tv/200":          # stagione intera uscita tutta insieme
        return {"name": "Binge", "status": "Returning Series",
                "last_episode_to_air": {"season_number": 3, "episode_number": 8, "air_date": giorno(0)}}
    if path == "/tv/200/season/3":
        return {"episodes": [{"episode_number": n, "air_date": giorno(0)} for n in range(1, 9)]}
    if path == "/tv/300":          # vecchia: niente da dire
        return {"name": "Vecchia", "status": "Returning Series",
                "last_episode_to_air": {"season_number": 1, "episode_number": 2, "air_date": giorno(60)}}
    if path == "/collection/10":
        return {"name": "Dune - Collezione", "parts": [
            {"id": 1001, "title": "Dune", "release_date": "2021-09-15"},
            {"id": 1002, "title": "Dune - Parte due", "release_date": giorno(3)},
            {"id": 1003, "title": "Dune - Parte tre", "release_date": giorno(-200)}]}
    raise AssertionError(path)


class Uscite(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows", "collections", "release_alerts", "notice_out"):
            con.execute(f"DELETE FROM {t}")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id) VALUES(1, '/s1', 'Serie', 100, 1)")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id) VALUES(2, '/s2', 'Binge', 200, 1)")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id) VALUES(3, '/s3', 'Vecchia', 300, 1)")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id, status) VALUES(4, '/s4', 'Finita', 400, 1, 'Ended')")
        for i, (sh, se, ep) in enumerate([(1, 2, 4), (2, 2, 1), (3, 1, 1), (4, 1, 1)]):
            con.execute("INSERT INTO items(kind, path, show_id, season, episode, library_id) VALUES('episode', ?, ?, ?, ?, 1)",
                        (f"/e{i}.mkv", sh, se, ep))
        con.execute("INSERT INTO items(kind, path, title, tmdb_id, collection_id, library_id) "
                    "VALUES('movie', '/m.mkv', 'Dune', 1001, 10, 1)")
        con.execute("INSERT INTO collections(id, name, parts, updated) VALUES(10, 'Dune - Collezione', ?, ?)",
                    (json.dumps([{"id": 1001}, {"id": 1002}]), time.time() - 3 * app.DAY))
        con.commit()
        con.close()
        self.patches = [mock.patch.object(app, "tmdb", side_effect=finto_tmdb),
                        mock.patch.object(app, "tmdb_key", return_value="k"),
                        mock.patch.object(app, "pc_name", return_value="Fra Server"),
                        mock.patch.object(app, "sync_soon")]
        for p in self.patches:
            p.start()
        self.libs = app.config.get("libraries")
        app.config["libraries"] = [{"id": 1, "owner": 7}]

    def tearDown(self):
        for p in self.patches:
            p.stop()
        app.config["libraries"] = self.libs

    def avvisi(self):
        con = app.db(raw=True)
        try:
            return [json.loads(r["body"]) for r in con.execute("SELECT body FROM notice_out WHERE user_id=7 ORDER BY id")]
        finally:
            con.close()

    def test_avvisi_e_niente_doppioni(self):
        app.releases_check()
        got = {a["title"]: a["body"] for a in self.avvisi()}
        self.assertEqual(set(a["kind"] for a in self.avvisi()), {"releases"})
        self.assertIn("Serie: nuovo episodio uscito", got)
        self.assertIn("episodio 5 «Il ritorno», uscito ieri", got["Serie: nuovo episodio uscito"])
        self.assertIn("non ancora su Fra Server", got["Serie: nuovo episodio uscito"])
        self.assertIn("Binge: è uscita la stagione 3", got)
        self.assertIn("Nuovo film della saga «Dune»", got)
        self.assertIn("Parte due", got["Nuovo film della saga «Dune»"])
        self.assertIn("Nuovo film annunciato nella saga «Dune»", got)
        self.assertEqual(len(got), 4)
        links = {a["title"]: a["link"] for a in self.avvisi()}
        self.assertRegex(links["Serie: nuovo episodio uscito"], r"^@[0-9a-f]{8}/#/show/\d+\?season=2$")
        self.assertRegex(links["Nuovo film della saga «Dune»"], r"^@[0-9a-f]{8}/#/saga/\d+$")
        con = app.db(raw=True)
        con.execute("UPDATE collections SET updated=0")
        con.commit()
        con.close()
        app.releases_check()             # stesso giorno: niente di nuovo
        self.assertEqual(len(self.avvisi()), 4)

    def test_primo_giro_muto(self):
        app.releases_check(notify=False)
        self.assertEqual(self.avvisi(), [])
        app.releases_check()
        self.assertEqual(self.avvisi(), [])

    def test_episodio_gia_sul_server(self):
        con = app.db(raw=True)
        con.execute("INSERT INTO items(kind, path, show_id, season, episode, library_id) VALUES('episode', '/x.mkv', 1, 2, 5, 1)")
        con.commit()
        con.close()
        app.releases_check()
        self.assertNotIn("Serie: nuovo episodio uscito", [a["title"] for a in self.avvisi()])

    def test_rete_che_cade_a_meta_giro(self):
        def cade(path, **params):
            if path.startswith("/collection/"):
                raise urllib.error.URLError("rete caduta")
            return finto_tmdb(path)
        with mock.patch.object(app, "tmdb", side_effect=cade), self.assertRaises(urllib.error.URLError):
            app.releases_check()
        self.assertEqual(self.avvisi(), [])
        app.releases_check()             # il giro dopo li dice tutti: nessuno era rimasto segnato come detto
        self.assertEqual(len(self.avvisi()), 4)

    def test_raccolta_senza_padrone(self):
        app.config["libraries"] = [{"id": 1}]
        self.assertEqual(app.releases_check(), 0)


if __name__ == "__main__":
    unittest.main()
