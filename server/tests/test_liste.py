"""Liste dell'account: i titoli TMDB si ritrovano sul server che li ha.
Avvio (da server/): python -m unittest tests.test_liste"""
import os
import tempfile
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class Liste(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows"):
            con.execute(f"DELETE FROM {t}")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id) VALUES(3, '/s', 'Dark', 70523)")
        for i, tm in ((7, 438631), (8, 438631), (9, None)):
            con.execute("INSERT INTO items(id, kind, path, title, tmdb_id, library_id) VALUES(?, 'movie', ?, 'Dune', ?, 1)",
                        (i, f"/f{i}.mkv", tm))
        con.commit()
        con.close()

    def test_trova_film_e_serie(self):
        out = app.by_tmdb("m438631,s70523,m1,x5,s,e1:1:1")
        self.assertEqual(out, {"m438631": {"kind": "movie", "id": 7}, "s70523": {"kind": "show", "id": 3}})

    def test_schede_portano_tmdb(self):
        con = app.db()
        try:
            film = app.item_json(con.execute("SELECT * FROM items WHERE id=7").fetchone())
            serie = app.show_json(con, con.execute("SELECT * FROM shows WHERE id=3").fetchone())
        finally:
            con.close()
        self.assertEqual((film["tmdb"], serie["tmdb"]), (438631, 70523))


if __name__ == "__main__":
    unittest.main()
