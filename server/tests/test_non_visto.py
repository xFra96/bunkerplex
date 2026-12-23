"""«Segna come non visto»: un episodio o un film iniziato per sbaglio torna come mai visto.
Avvio (da server/): python -m unittest tests.test_non_visto"""
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def segna(item_id, visto):
    return app.set_watched(item_id, {"watched": visto})


class NonVisto(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows", "user_items"):
            con.execute(f"DELETE FROM {t}")
        con.execute("INSERT INTO shows(id, folder, title) VALUES(1, '/s', 'Serie')")
        now = time.time()
        # E1 e E2 visti, E5 iniziato per sbaglio (e' l'ultimo guardato)
        for i, ep, w, pos, lp in ((11, 1, 1, 0, now - 300), (12, 2, 1, 0, now - 200),
                                  (13, 3, 0, 0, 0), (15, 5, 0, 400, now - 10)):
            con.execute("INSERT INTO items(id, kind, path, show_id, season, episode, title, duration, "
                        "watched, position, last_played, library_id) VALUES(?, 'episode', ?, 1, 1, ?, ?, 2400, ?, ?, ?, 1)",
                        (i, f"/s/{i}.mkv", ep, f"E{ep}", w, pos, lp))
        con.execute("INSERT INTO items(id, kind, path, title, duration, position, last_played, library_id) "
                    "VALUES(20, 'movie', '/f.mkv', 'Film', 6000, 900, ?, 1)", (now - 5,))
        con.commit()
        con.close()
        self.p = mock.patch.object(app, "get_libraries", return_value=[])
        self.p.start()

    def tearDown(self):
        self.p.stop()

    def home_ids(self):
        h = app.home()
        return [x["id"] for x in h["continue"]], [x["id"] for x in h["nextup"]]

    def test_film_esce_da_continua(self):
        self.assertIn(20, self.home_ids()[0])
        segna(20, False)
        self.assertNotIn(20, self.home_ids()[0])
        con = app.db()
        r = con.execute("SELECT position, watched, last_played FROM items WHERE id=20").fetchone()
        con.close()
        self.assertEqual((r["position"], r["watched"], r["last_played"]), (0, 0, 0))

    def test_episodio_torna_al_prossimo_giusto(self):
        cont, nxt = self.home_ids()
        self.assertIn(15, cont)
        segna(15, False)
        cont, nxt = self.home_ids()
        self.assertNotIn(15, cont)
        # Dopo E2 visto, il prossimo e' E3 (non resta appeso a E5)
        self.assertEqual(nxt, [13])

    def test_punto_di_ripresa_di_una_versione_piu_lunga(self):
        con = app.db(raw=True)
        con.execute("DELETE FROM cloud_state")
        con.execute("UPDATE items SET tmdb_id=77 WHERE id=20")          # qui dura 6000 secondi
        con.execute("INSERT INTO items(id, kind, path, title, duration, library_id, tmdb_id) "
                    "VALUES(21, 'movie', '/lunga.mkv', 'Film', 9000, 1, 77)")
        app.remember_cloud(con, 1, [{"k": "m77", "pos": 7000, "w": 0, "lp": 5, "t": 5}])
        con.commit()
        app.apply_cloud_state(1)
        got = dict(con.execute("SELECT item_id, position FROM user_items WHERE user_id=1").fetchall())
        con.execute("DELETE FROM cloud_state")
        con.commit()
        con.close()
        self.assertEqual(got, {20: 0, 21: 7000})

    def test_segna_visto_resta_come_prima(self):
        segna(15, True)
        con = app.db()
        r = con.execute("SELECT position, watched, last_played FROM items WHERE id=15").fetchone()
        con.close()
        self.assertEqual((r["position"], r["watched"]), (0, 1))
        self.assertGreater(r["last_played"], 0)

    def test_con_account(self):
        u = {"id": 7, "libs": [1]}
        tok = app.CURRENT.set(u)
        try:
            with mock.patch.object(app, "sync_soon"):
                con = app.db()
                app.set_state(con, [20], position=900, last_played=time.time())
                con.commit()
                con.close()
                self.assertIn(20, self.home_ids()[0])
                segna(20, False)
                self.assertNotIn(20, self.home_ids()[0])
        finally:
            app.CURRENT.reset(tok)


if __name__ == "__main__":
    unittest.main()
