"""Consigli «Perché hai visto…»: dai titoli guardati ai consigliati di TMDB, quelli di qui
come schede, gli altri da cercare sugli altri server; mai titoli gia' visti.
Avvio (da server/): python -m unittest tests.test_consigli"""
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402


def finto_tmdb(path, _key=None, **params):
    if path == "/movie/603/recommendations":
        return {"results": [
            {"id": 604, "title": "Matrix Reloaded", "release_date": "2003-05-15", "vote_count": 900, "vote_average": 7.0,
             "poster_path": "/r.jpg"},
            {"id": 605, "title": "Matrix Revolutions", "release_date": "2003-11-05", "vote_count": 800,
             "vote_average": 6.7, "poster_path": "/v.jpg"},
            {"id": 606, "title": "Già visto", "vote_count": 500},
            {"id": 607, "title": "Sconosciuto", "vote_count": 2},
        ] + [{"id": 700 + n, "title": f"Altro {n}", "vote_count": 100} for n in range(10)]}
    if path == "/movie/603/similar":
        return {"results": []}
    if path == "/movie/603":
        return {"title": "Matrix"}
    if path.startswith("/tv/1399"):
        return {"name": "Il Trono di Spade", "results": [{"id": 1400, "name": "Serie consigliata", "vote_count": 80}]}
    return {"results": []}


class Consigli(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows", "user_items", "recs_cache", "cloud_state"):
            con.execute(f"DELETE FROM {t}")
        now = time.time()
        con.execute("INSERT INTO items(id, kind, path, title, tmdb_id, watched, last_played, library_id) "
                    "VALUES(1, 'movie', '/m/1.mkv', 'Matrix', 603, 1, ?, 1)", (now - 100,))
        con.execute("INSERT INTO items(id, kind, path, title, tmdb_id, library_id) VALUES(2, 'movie', '/m/2.mkv', 'Matrix Reloaded', 604, 1)")
        con.execute("INSERT INTO items(id, kind, path, title, tmdb_id, watched, library_id) "
                    "VALUES(3, 'movie', '/m/3.mkv', 'Già visto', 606, 1, 1)")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id) VALUES(9, '/s', 'Il Trono di Spade', 1399, 1)")
        con.commit()
        con.close()
        self.patches = [mock.patch.object(app, "tmdb", side_effect=finto_tmdb),
                        mock.patch.object(app, "tmdb_key", return_value="k"),
                        mock.patch.object(app, "get_libraries", return_value=[])]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def test_perche_hai_visto(self):
        rows = app.recs()["rows"]
        self.assertEqual(len(rows), 1)
        r = rows[0]
        self.assertEqual(r["seed"], {"k": "m603", "title": "Matrix"})
        # Di qui: la scheda vera; il visto (606) e il quasi sconosciuto (607) no
        self.assertEqual([(x["id"], x["rk"]) for x in r["items"]], [(2, "m604")])
        keys = [x["k"] for x in r["others"]]
        self.assertEqual(keys[0], "m605")
        self.assertNotIn("m606", keys)
        self.assertNotIn("m607", keys)
        self.assertEqual(r["others"][0]["poster"], "https://image.tmdb.org/t/p/w342/v.jpg")
        self.assertEqual(r["others"][0]["year"], 2003)

    def test_cache_e_visti_dagli_altri_server(self):
        app.recs()
        # Visto altrove (copia dei visti dell'account): sparisce anche qui, senza richiedere TMDB
        con = app.db(raw=True)
        con.execute("INSERT INTO cloud_state(user_id, k, kind, a, pos, w, fav, lp, t) VALUES(5, 'm605', 'm', 605, 0, 1, 0, ?, ?)",
                    (time.time(), time.time()))
        con.commit()
        con.close()
        app.tmdb.reset_mock()
        user = {"id": 5, "sid": 5, "libs": [1], "kids": False}
        tok = app.CURRENT.set(user)
        try:
            rows = app.recs()["rows"]
        finally:
            app.CURRENT.reset(tok)
        # il film visto altrove e' il piu' recente: diventa anche lui un titolo di partenza
        keys = [x["k"] for r in rows for x in r["others"]]
        self.assertNotIn("m605", keys)

    def test_apri_da_id_tmdb(self):
        self.assertEqual(app.by_tmdb("m604"), {"href": "#/item/2"})
        self.assertEqual(app.by_tmdb("s1399"), {"href": "#/show/9"})
        with self.assertRaises(app.HTTPException):
            app.by_tmdb("m999")
        with self.assertRaises(app.HTTPException):
            app.by_tmdb("x1")

    def test_elenco_titoli_per_il_servizio(self):
        self.assertEqual(app.catalog_keys([1]), ["m603", "m604", "m606", "s1399"])
        self.assertEqual(app.catalog_keys([]), [])


if __name__ == "__main__":
    unittest.main()


class CosaGuardo(unittest.TestCase):
    """«Cosa guardo?»: poche risposte, idee solo tra i titoli di questo catalogo."""

    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows", "user_items"):
            con.execute(f"DELETE FROM {t}")
        film = [  # id, titolo, generi, minuti, voto, visto
            (1, "Risate", '["Commedia"]', 95, 7.2, 0),
            (2, "Lunghissimo", '["Commedia"]', 190, 8.0, 0),
            (3, "Paura", '["Horror"]', 90, 7.0, 0),
            (4, "Cartone", '["Animazione", "Famiglia"]', 88, 7.6, 0),
            (5, "Visto", '["Commedia"]', 90, 9.0, 1),
        ]
        for i, t, g, m, v, w in film:
            con.execute("INSERT INTO items(id, kind, path, title, genres, duration, rating, watched, library_id) "
                        "VALUES(?, 'movie', ?, ?, ?, ?, ?, ?, 1)", (i, f"/m/{i}.mkv", t, g, m * 60, v, w))
        con.commit()
        con.close()

    def idee(self, **kw):
        base = {"kind": "", "time_": "", "mood": "", "who": "", "seen": "", "seed": 1}
        base.update(kw)
        return [x["title"] for x in app.stasera(**base)["items"]]

    def test_ridere_poco_tempo(self):
        out = self.idee(kind="movie", time_="breve", mood="ridere", who="solo")
        self.assertEqual(out[0], "Risate")
        self.assertNotIn("Visto", out)
        self.assertLess(out.index("Risate"), out.index("Lunghissimo"))

    def test_famiglia_niente_horror_in_cima(self):
        out = self.idee(kind="movie", time_="normale", mood="ridere", who="famiglia")
        self.assertEqual(out[-1], "Paura")
        self.assertIn(out[0], ("Cartone", "Risate"))

    def test_anche_i_visti(self):
        self.assertIn("Visto", self.idee(seen="1"))

    def test_perche(self):
        x = app.stasera(kind="movie", time_="breve", mood="ridere", who="", seen="", seed=3)["items"][0]
        self.assertIn("Commedia", x["why"])
