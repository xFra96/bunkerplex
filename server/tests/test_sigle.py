"""Sigla iniziale e titoli di coda dall'audio. Avvio (da server/): python -m unittest tests.test_sigle"""
import os
import random
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
from tests.test_riassunto import noise  # noqa: E402
import sigle  # noqa: E402


def again(rng, pts):
    """La stessa musica in un altro file: quasi nessun punto uguale per intero."""
    return [v ^ sum(1 << b for b in rng.sample(range(32), rng.randint(1, 4))) for v in pts]


class Confronto(unittest.TestCase):
    def setUp(self):
        self.rng = random.Random(8)

    def head(self, before, *parts):
        """I primi minuti di un episodio: una scena lunga 'before' secondi, poi la sigla."""
        pts = noise(self.rng, before) + [v for p in parts for v in again(self.rng, p)]
        return pts + noise(self.rng, 600 - len(pts) * sigle.POINT)

    def near(self, found, start, end):
        self.assertTrue(found)
        self.assertAlmostEqual(found[0][1], start, delta=1)
        self.assertAlmostEqual(found[0][2], end, delta=1)

    def test_quasi_nessun_punto_identico(self):
        song = noise(self.rng, 40)
        a, b = self.head(95, song), self.head(10, song)
        self.assertLess(len(set(a) & set(b)), 3)
        found = sigle.find_intro(a, [("b", b)])
        self.near(found, 95, 135)
        self.assertEqual(found[1][0], "b")
        self.assertAlmostEqual(found[1][1], 10, delta=1)

    def test_corta_solo_se_la_confermano(self):
        song = noise(self.rng, 10)
        a, b, c = self.head(60, song), self.head(150, song), self.head(5, song)
        self.assertEqual(sigle.find_intro(a, [("b", b)]), [])
        self.assertEqual(sigle.find_intro(a, [("b", b), ("x", self.head(0))]), [])
        found = sigle.find_intro(a, [("b", b), ("x", self.head(0)), ("c", c)])
        self.near(found, 60, 70)
        self.assertEqual([x[0] for x in found[1:]], ["b", "c"])

    def test_due_copie_dello_stesso_video(self):
        a = noise(self.rng, 600)
        self.assertEqual(sigle.find_intro(a, [("copia", again(self.rng, a))]), [])
        self.assertEqual(sigle.find_credits(a[:3000], [("copia", again(self.rng, a[:3000]))]), [])

    def test_pezzo_che_cambia(self):
        """La sigla dei Simpson: ogni volta un'altra frase alla lavagna, e un'altra gag del divano."""
        first, last = noise(self.rng, 14), noise(self.rng, 25)
        a, b = (self.head(before, first, noise(self.rng, 15), last) for before in (3, 60))
        self.near(sigle.find_intro(a, [("b", b)]), 3, 57)

    def test_vicino_che_ne_ha_solo_una_parte(self):
        """Vince il tratto che contiene quelli degli altri, non il primo trovato."""
        song = noise(self.rng, 22)
        part = song[:int(12 / sigle.POINT)]
        near = [(name, self.head(before, what)) for name, before, what in
                (("b", 5, part), ("c", 40, part), ("d", 90, song), ("e", 10, song))]
        self.near(sigle.find_intro(self.head(70, song), near), 70, 92)

    def test_musica_in_mezzo_non_e_la_coda(self):
        theme, end = noise(self.rng, 35), noise(self.rng, 40)

        def tail(*parts):
            pts = [v for p in parts for v in (noise(self.rng, p) if isinstance(p, int) else again(self.rng, p))]
            return pts + noise(self.rng, 420 - len(pts) * sigle.POINT)
        self.assertEqual(sigle.find_credits(tail(80, theme), [("b", tail(120, theme))]), [])
        self.near(sigle.find_credits(tail(80, theme, 210, end), [("b", tail(200, end)), ("c", tail(340, end))]), 325, 365)

    def test_uno_alla_volta(self):
        """Trovata la sigla, gli altri vicini non si leggono."""
        song, read = noise(self.rng, 40), []

        def others():
            for name in ("b", "c", "d"):
                read.append(name)
                yield name, self.head(20, song)
        self.assertTrue(sigle.find_intro(self.head(30, song), others()))
        self.assertEqual(read, ["b"])


class Stagione(unittest.TestCase):
    """Cosa resta scritto nel catalogo."""
    def setUp(self):
        app.init_db()
        self.con = app.db(raw=True)
        self.addCleanup(self.con.close)
        self.con.execute("DELETE FROM items")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        rng = random.Random(9)
        song, end = noise(rng, 40), noise(rng, 30)
        self.audio = {}
        for n in (1, 2, 3):
            self.audio[n, "h"] = noise(rng, 50 * n) + again(rng, song) + noise(rng, 560 - 50 * n)
            self.audio[n, "t"] = noise(rng, 350) + again(rng, end) + noise(rng, 40)
        for name, new in (("sigle_points", lambda r, part, *a: self.audio[r["id"], part]),
                          ("file_tracks", lambda r, kind: []), ("sigle_stop", lambda: False)):
            p = mock.patch.object(app, name, new)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(app.sigle, "look_back", return_value=(0, "n" * 1200))      # titoli mai su fondo nero
        self.image = p.start()
        self.addCleanup(p.stop)

    def add(self, n, **more):
        path = Path(self.tmp.name, f"{n}.mkv")
        path.touch()
        row = dict({"id": n, "kind": "episode", "path": str(path), "show_id": 1, "season": 1, "episode": n,
                    "title": "", "duration": 2400, "size": 5}, **more)
        self.con.execute(f"INSERT INTO items({', '.join(row)}) VALUES({', '.join('?' * len(row))})", list(row.values()))
        self.con.commit()

    def look(self):
        app.sigle_season(self.con, 1, 1, only={r[0] for r in self.con.execute(
            "SELECT id FROM items WHERE marks_v<?", (app.MARKS_V,))}, nice=True)
        return {r["id"]: r for r in self.con.execute("SELECT * FROM items")}

    def test_una_puntata_per_volta(self):
        """La prima puntata resta senza sigla finche' non arriva la seconda."""
        self.add(1)
        got = self.look()
        self.assertEqual((got[1]["intro_e"], got[1]["credits_s"], got[1]["marks_v"]), (None, None, app.MARKS_V))
        self.add(2)
        got = self.look()
        for n in (1, 2):
            self.assertAlmostEqual(got[n]["intro_s"], 50 * n, delta=1)
            self.assertAlmostEqual(got[n]["intro_e"], 50 * n + 40, delta=1)
            self.assertAlmostEqual(got[n]["credits_s"], 2400 - 420 + 350, delta=1)

    def test_scena_dopo_i_titoli(self):
        """Una puntata che dopo i titoli ha ancora una scena resta senza, anche se la musica e' quella delle altre."""
        seen = {n: "n" * 1200 for n in (1, 2, 3)}
        seen[2] = "n" * 1150 + "c" * 20 + "n" * 30
        self.image.side_effect = lambda path, *a, **k: (0, seen[int(Path(path).stem)])
        self.add(1)
        self.add(2)
        self.assertEqual([r["credits_s"] and round(r["credits_s"]) for r in self.look().values()], [2330, None])
        self.add(3)
        self.assertEqual([r["credits_s"] and round(r["credits_s"]) for r in self.look().values()], [2330, None, 2330])

    def test_giro_nuovo(self):
        """Rifacendo il giro la sigla che si sa resta; dove partono i titoli di coda si cerca da capo."""
        self.add(1, intro_s=3, intro_e=33, credits_s=1500, marks_v=1)
        self.add(2, marks_v=1)
        self.image.return_value = 0, "n" * 1111 + "c" * 89
        got = self.look()
        self.assertEqual((got[1]["intro_s"], got[1]["intro_e"], got[1]["credits_s"]), (3, 33, 2222))
        self.assertAlmostEqual(got[2]["intro_s"], 100, delta=1)

    def test_cartello_del_titolo(self):
        """Dragon Ball Z: i capitoli dicono solo dov'e' il riassunto. La musica uguale in ogni puntata e' quella del
        titolo, che si vuole vedere."""
        for n in (1, 2, 3):
            self.add(n, intro_s=50 * n if n == 1 else None, intro_e=50 * n + 9 if n == 1 else None)
        with mock.patch.object(app, "file_tracks", lambda r, kind: [[0, 90, "Prologo"], [90, 2400, "Parte 1"]] if r["id"] > 1 else []):
            got = self.look()
        self.assertEqual([got[n]["intro_e"] for n in (1, 2, 3)], [None] * 3)
        self.assertAlmostEqual(got[1]["credits_s"], 2330, delta=1)

    def test_con_la_fretta(self):
        """Episodio appena avviato: si confronta con chi e' gia' stato ascoltato e con tre altri."""
        for n in range(1, 9):
            self.add(n)
        heard = []

        def points(r, part, *a):
            heard.append((part, r["id"]))
            return []
        folder = Path(self.tmp.name)
        r = self.con.execute("SELECT * FROM items WHERE id=8").fetchone()
        (folder / "8-5-2400-h.fp.gz").touch()
        (folder / "1-5-2400-h.fp.gz").touch()
        with mock.patch.object(app, "SIGLE_DIR", folder), mock.patch.object(app, "sigle_points", points):
            self.assertTrue(app.sigle_episode(self.con, r, False))
        self.assertEqual([n for part, n in heard if part == "h"], [8, 7, 6, 5, 1])

    def test_qualcuno_inizia_a_guardare(self):
        """Si lascia li' senza segnare l'episodio come fatto."""
        self.add(1)
        self.add(2)
        with mock.patch.object(app, "sigle_stop", side_effect=[False, True]):
            app.sigle_season(self.con, 1, 1)
        self.assertEqual([tuple(r) for r in self.con.execute("SELECT marks_v, intro_e FROM items")], [(0, None)] * 2)
        self.con.execute("DELETE FROM items WHERE id=2")       # ...o mentre si guardano le immagini
        with mock.patch.object(app, "sigle_stop", side_effect=[False, True, True]):
            app.sigle_season(self.con, 1, 1)
        self.image.assert_called_once()
        self.assertEqual(self.con.execute("SELECT marks_v FROM items").fetchone()[0], 0)

    def test_riassunto_interrotto(self):
        """Qualcuno comincia a guardare mentre se ne ascolta l'inizio: le puntate prima sono gia' da parte."""
        self.add(1)
        self.add(2)
        self.audio.update({(1, "f"): self.audio[1, "h"], (2, "h"): []})
        r = self.con.execute("SELECT * FROM items WHERE id=2").fetchone()
        with mock.patch.object(app.sigle, "sub_tracks", return_value=[]):
            self.assertIs(app.sigle_recap(self.con, r, lambda: True), False)
        self.assertEqual(self.con.execute("SELECT recap_v FROM items WHERE id=2").fetchone()[0] or 0, 0)

    def test_stagione_nuova(self):
        """La prima puntata di una stagione si confronta con quelle di prima."""
        self.add(1)
        self.add(2, season=2, episode=1)
        self.con.execute("UPDATE items SET marks_v=? WHERE id=1", (app.MARKS_V,))
        app.sigle_season(self.con, 1, 2)
        self.assertEqual([round(r[0]) for r in self.con.execute("SELECT intro_e FROM items ORDER BY id")], [90, 140])

    def test_file_cambiato(self):
        """Un altro file al suo posto, o una copia che adesso e' intera: si cerca da capo."""
        self.add(1, intro_s=3, intro_e=33, credits_s=2222, recap_s=0, recap_e=2, marks_v=app.MARKS_V, recap_v=app.RECAP_V)
        marks = "intro_s, intro_e, credits_s, recap_s, recap_e, marks_v, recap_v"
        before = tuple(self.con.execute(f"SELECT {marks} FROM items").fetchone())
        for same in ({"size": 5, "duration": 2400.4}, {"reader": 9}, {"duration": 2400}):
            app.save_probe(self.con, 1, same)
            self.assertEqual(tuple(self.con.execute(f"SELECT {marks} FROM items").fetchone()), before)
        for other in ({"size": 6, "duration": 2400}, {"duration": 2500}):
            app.save_probe(self.con, 1, other)
            self.assertEqual(tuple(self.con.execute(f"SELECT {marks} FROM items").fetchone()), (None,) * 5 + (0, 0))
            self.con.execute("UPDATE items SET intro_s=3, intro_e=33, credits_s=2222, recap_s=0, recap_e=2, marks_v=2, recap_v=4")


if __name__ == "__main__":
    unittest.main()
