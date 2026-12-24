"""Da dove si riprende: la Home e la pagina di una serie propongono la stessa puntata, e quello che si riguarda e si
lascia a meta' riparte da li'. Avvio (da server/): python -m unittest tests.test_da_dove_riprendo"""
import os
import random
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

IO = {"id": 7, "libs": [1]}


class DaDoveRiprendo(unittest.TestCase):
    def setUp(self):
        app.init_db()
        self.con = app.db(raw=True)
        self.addCleanup(self.con.close)
        for t in ("items", "shows", "user_items", "user_shows"):
            self.con.execute(f"DELETE FROM {t}")
        self.con.execute("INSERT INTO shows(id, folder, title, library_id) VALUES(1, '/s', 'Serie', 1)")
        # Due speciali, due stagioni di quattro puntate; il numero dice stagione e puntata
        for s, e in [(0, 1), (0, 2)] + [(s, e) for s in (1, 2) for e in (1, 2, 3, 4)]:
            self.puntata(s * 100 + e, s, e)
        self.con.execute("INSERT INTO items(id, kind, path, title, duration, library_id) VALUES(9, 'movie', '/f.mkv', 'Film', 6000, 1)")
        self.con.commit()
        tok = app.CURRENT.set(IO)
        self.addCleanup(app.CURRENT.reset, tok)
        for nome, valore in (("get_libraries", []), ("sync_soon", None)):
            p = mock.patch.object(app, nome, return_value=valore)
            p.start()
            self.addCleanup(p.stop)
        self.ora = time.time()
        p = mock.patch.object(time, "time", self.orologio)
        p.start()
        self.addCleanup(p.stop)

    def orologio(self):
        self.ora += 1
        return self.ora

    def puntata(self, numero, s, e, path=""):
        self.con.execute("INSERT INTO items(id, kind, path, show_id, season, episode, title, duration, library_id) "
                         "VALUES(?, 'episode', ?, 1, ?, ?, ?, 2400, 1)", (numero, path or f"/s/{numero}.mkv", s, e, f"E{e}"))

    def guarda(self, numero, fino=None):
        """Fino al secondo «fino», o tutta."""
        app.save_progress(numero, 2400 if fino is None else fino, 0, ended=fino is None)

    def home(self):
        """(lasciati a meta', prossime puntate)"""
        h = app.home()
        return [x["id"] for x in h["continue"]], [x["id"] for x in h["nextup"]]

    def scheda(self):
        return app.show_detail(1)["up_next"]["id"]

    def test_un_film_gia_visto_lasciato_a_meta(self):
        def inizio():
            return app.play_info(self.con_mia, app.get_item(self.con_mia, 9))["start"]
        self.con_mia = app.db()
        self.addCleanup(self.con_mia.close)
        self.guarda(9)
        self.assertEqual((self.home(), inizio()), (([], []), 0))
        self.guarda(9, 1500)
        self.assertEqual((self.home(), inizio()), (([9], []), 1500))
        app.set_watched(9, {"watched": True})               # «Togli da Continua a guardare»: resta visto
        self.assertEqual((self.home(), inizio(), app.item_detail(9)["watched"]), (([], []), 0, True))

    def test_aperta_e_chiusa_subito(self):
        """Finita una puntata parte la successiva, e la si chiude: la serie resta nella Home."""
        self.guarda(101)
        self.assertEqual((self.home(), self.scheda()), (([], [102]), 102))
        self.guarda(102, 6)
        self.assertEqual((self.home(), self.scheda()), (([], [102]), 102))

    def test_riguardarne_una_vecchia(self):
        for n in (101, 102, 103):
            self.guarda(n)
        self.guarda(101, 900)
        self.assertEqual((self.home(), self.scheda()), (([101], []), 101))
        self.guarda(101)
        self.assertEqual((self.home(), self.scheda()), (([], [104]), 104))

    def test_cominciata_dalla_seconda_stagione(self):
        self.guarda(201)
        self.assertEqual((self.home(), self.scheda()), (([], [202]), 202))
        for n in (202, 203, 204):
            self.guarda(n)
        self.assertEqual((self.home(), self.scheda()), (([], []), 101))      # dopo non c'e' altro: la prima non vista

    def test_gli_speciali_non_sono_l_inizio(self):
        self.assertEqual((self.home(), self.scheda()), (([], []), 101))
        app.show_watched(1, {"watched": True})
        self.assertEqual((self.home(), self.scheda()), (([], []), 101))
        app.show_watched(1, {"watched": False, "season": 0})
        self.assertEqual(self.scheda(), 1)

    def test_due_copie_della_stessa_puntata(self):
        self.puntata(1101, 1, 1, "/s/altra copia.mkv")
        self.con.commit()
        self.guarda(101)
        self.assertEqual((self.home(), self.scheda()), (([], [102]), 102))

    def test_la_scheda_come_la_home(self):
        """Mosse a caso: quando la Home propone una puntata, la scheda propone la stessa."""
        caso = random.Random(5)
        numeri = [r[0] for r in self.con.execute("SELECT id FROM items WHERE show_id=1")]
        for _ in range(150):
            n = caso.choice(numeri)
            caso.choice((lambda: self.guarda(n), lambda: self.guarda(n, 5), lambda: self.guarda(n, 1000),
                         lambda: app.set_watched(n, {"watched": True}), lambda: app.set_watched(n, {"watched": False}),
                         lambda: app.show_watched(1, {"watched": caso.random() < .5, "season": n // 100})))()
            meta, prossime = self.home()
            ultimi = {x["id"]: x["last_played"] for x in app.home()["continue"]}
            if prossime:
                self.assertEqual(self.scheda(), prossime[0])
            elif meta and self.con.execute("SELECT MAX(last_played) FROM user_items").fetchone()[0] == ultimi[meta[0]]:
                self.assertEqual(self.scheda(), meta[0])

    def test_i_punti_di_prima(self):
        """Fino al 24/12/2026 restavano scritti senza servire: non devono riempire la Home tutti insieme."""
        self.con.executemany("INSERT INTO user_items(user_id, item_id, watched, position, last_played) VALUES(7, ?, ?, 800, ?)",
                             [(9, 1, 1797000000), (101, 0, 1797000000), (102, 1, 1798200000)])
        self.con.commit()
        tok = app.CURRENT.set(None)
        app.init_db()                   # all'avvio
        app.CURRENT.reset(tok)
        self.assertEqual(self.home()[0], [102, 101])


if __name__ == "__main__":
    unittest.main()
