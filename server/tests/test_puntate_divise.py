"""Una puntata divisa in due file («part 1», «part 2»): sono due pezzi, non due copie.
Avvio (da server/): python -m unittest tests.test_puntate_divise"""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

FILES = {1: (1, 9, "The Office S01E09"),
         3: (1, 10, "The Office S01E10 - parte 2"), 2: (1, 10, "The Office S01E10 - parte 1"),
         4: (1, 11, "The Office S01E11 720p"), 5: (1, 11, "The Office S01E11 1080p"),
         6: (1, 12, "The Office S01E12 Sotto stress part 1"), 7: (1, 13, "The Office S01E13 Sotto stress part 2")}


class PuntateDivise(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows", "user_items", "user_shows", "cloud_state"):
            con.execute(f"DELETE FROM {t}")
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id) VALUES(1, '/s', 'The Office', 2316)")
        con.executemany("INSERT INTO items(id, kind, path, show_id, season, episode, title, library_id) "
                        "VALUES(?, 'episode', ?, 1, ?, ?, ?, 1)",
                        [(i, f"/s/{name}.mkv", s, e, f"E{e}") for i, (s, e, name) in FILES.items()])
        app.mark_pieces(con)
        con.commit()
        self.con = con
        self.addCleanup(con.close)

    def pieces(self):
        app.mark_pieces(self.con)
        return {r["id"]: r["piece"] for r in self.con.execute("SELECT id, piece FROM items WHERE piece>0")}

    def aggiungi(self, i, name):
        self.con.execute("INSERT INTO items(id, kind, path, show_id, season, episode, title, library_id) "
                         "VALUES(?, 'episode', ?, 1, 1, 10, 'E10', 1)", (i, f"/altro/{name}.mkv"))

    def test_si_guardano_una_dopo_l_altra(self):
        seen, r = [], app.get_item(self.con, 1)
        while r:
            seen.append(r["id"])
            r = app.next_episode(self.con, r)
        self.assertEqual(seen, [1, 2, 3, 4, 6, 7])
        with mock.patch.object(app, "get_libraries", return_value=[]):
            eps = [e for s in app.show_detail(1)["seasons"] for e in s["episodes"]]
            self.assertEqual([app.item_detail(i)["next"] for i in (1, 3, 7)], [2, 4, 0])    # «Successivo» nel telecomando
        self.assertEqual([e["title"] for e in eps][:4], ["E9", "E10 · parte 1", "E10 · parte 2", "E11"])
        self.con.execute("UPDATE items SET title='part 1' WHERE id=2")      # senza scheda: il titolo del file
        self.assertEqual(app.item_json(app.get_item(self.con, 2))["title"], "part 1")

    def test_nei_doppioni_solo_le_copie_vere(self):
        self.assertEqual([[r["id"] for r in g["items"]] for g in app.duplicate_groups(self.con)], [[4, 5]])
        self.aggiungi(8, "The Office 1x10 Part.1")
        self.assertEqual(self.pieces(), {2: 1, 3: 2, 8: 1})
        self.assertEqual([(g["title"], [r["id"] for r in g["items"]]) for g in app.duplicate_groups(self.con)],
                         [("The Office · stagione 1, episodio 10, parte 1", [2, 8]),
                          ("The Office · stagione 1, episodio 11", [4, 5])])

    def test_pezzi_solo_se_lo_dicono_tutti_i_nomi(self):
        self.assertEqual(self.pieces(), {2: 1, 3: 2})
        self.aggiungi(8, "The Office S01E10 intero")          # accanto alla puntata intera: tornano copie
        self.assertEqual(self.pieces(), {})
        self.con.execute("DELETE FROM items WHERE id IN (3, 8)")   # tolta la parte 2: la 1 e' una puntata sola
        self.assertEqual(self.pieces(), {})

    def test_una_parte_vista_non_segna_l_altra(self):
        with mock.patch.object(app, "sync_soon"):
            tok = app.CURRENT.set({"id": 7, "libs": [1]})
            try:
                con = app.db()
                app.set_state(con, [1, 2], watched=1, last_played=5)
                con.commit()
                con.close()
            finally:
                app.CURRENT.reset(tok)
        with mock.patch.object(app.accounts, "call") as sent:
            app.push_state(7, "t")
        rows = [r["k"] for c in sent.call_args_list for r in c.args[2]["rows"]]
        self.assertEqual(rows, ["e2316:1:9"])
        app.remember_cloud(self.con, 7, [{"k": "e2316:1:10", "pos": 0, "w": 1, "lp": 9, "t": 9e9}])
        self.con.commit()
        app.apply_cloud_state(7)
        seen = {r["item_id"] for r in self.con.execute("SELECT item_id FROM user_items WHERE user_id=7 AND watched=1")}
        self.assertEqual(seen, {1, 2})


if __name__ == "__main__":
    unittest.main()
