"""«Da vedere» e quello che si guarda hanno ognuno la sua ora: si uniscono con l'account senza cancellarsi a vicenda."""
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())

from fastapi import HTTPException  # noqa: E402

from tests.tutto import app  # noqa: E402


class DaVedere(unittest.TestCase):
    def setUp(self):
        app.CURRENT.set(None)
        app.init_db()
        self.con = app.db(raw=True)
        for t in ("items", "shows", "user_items", "user_shows", "cloud_state"):
            self.con.execute(f"DELETE FROM {t}")
        self.con.execute("INSERT INTO items(id, kind, title, path, tmdb_id, library_id, duration) "
                         "VALUES(1, 'movie', 'Dune', '/f/dune.mkv', 10, 1, 9000)")
        self.con.execute("INSERT INTO shows(id, title, folder, tmdb_id, library_id) VALUES(4, 'Dark', '/s/dark', 20, 1)")
        self.con.commit()
        app.CURRENT.set({"id": 7, "libs": [1]})
        self.addCleanup(app.CURRENT.set, None)
        self.addCleanup(self.con.close)
        self.ora = time.time()

    def riga(self):
        return self.con.execute("SELECT position, watched, fav, t, dirty FROM user_items WHERE item_id=1").fetchone()

    def scelgo(self, dentro, kind="movie", id=1):
        self.assertEqual(app.set_fav({"kind": kind, "id": id, "fav": dentro}), {"ok": True})

    def in_lista(self):
        return [(x["title"], x["fav"]) for x in app.mylist()]

    def dal_servizio(self, *righe):
        app.remember_cloud(self.con, 7, righe)
        self.con.commit()
        app.apply_cloud_state(7)

    def mandati(self, durante=lambda: None):
        """Quello che parte per il servizio; durante: cosa succede mentre parte."""
        righe = []

        def call(metodo, path, body=None, token=None, *a):
            righe.extend(body["rows"])
            durante()
            return {"ok": True}
        with mock.patch.object(app.accounts, "call", call):
            app.push_state(7, "t")
        return righe

    def test_premuto_altrove_non_tocca_il_punto_di_qui(self):
        app.save_progress(1, 1800, 9000)
        punto = self.riga()["t"]
        # Il servizio ha la scelta nuova e un punto vecchio
        self.dal_servizio({"k": "m10", "pos": 5, "w": 0, "fav": self.ora + 1, "lp": 1, "t": self.ora - 900})
        r = self.riga()
        self.assertEqual((r["position"], r["t"], r["dirty"]), (1800, punto, 1))
        self.assertEqual(self.in_lista(), [("Dune", True)])
        self.assertEqual([(x["pos"], x["fav"] > 0) for x in self.mandati()], [(1800, True)])

    def test_premuto_qui_non_dice_niente_del_punto(self):
        self.scelgo(True)
        self.assertEqual([(x["k"], x["pos"], x["t"]) for x in self.mandati()], [("m10", 0, 0)])
        # Il punto di un altro server, anche di prima, vale
        self.dal_servizio({"k": "m10", "pos": 700, "w": 0, "fav": 0, "lp": 5, "t": self.ora - 60})
        self.assertEqual((self.riga()["position"], self.in_lista()), (700, [("Dune", True)]))

    def test_tolto_si_ricorda_quando(self):
        self.scelgo(True)
        messo = self.riga()["fav"]
        self.scelgo(False)
        self.assertEqual(self.in_lista(), [])
        self.assertFalse(app.item_detail(1)["fav"])
        self.assertLess(self.mandati()[0]["fav"], -messo)
        # Un server rimasto indietro non lo rimette, uno che l'ha scelto dopo si'
        self.dal_servizio({"k": "m10", "fav": messo, "t": self.ora})
        self.assertEqual(self.in_lista(), [])
        self.dal_servizio({"k": "m10", "fav": time.time() + 5, "t": self.ora})
        self.assertEqual(self.in_lista(), [("Dune", True)])

    def test_serie(self):
        self.scelgo(True, "show", 4)
        self.assertEqual([(x["k"], x["fav"] > 0, x["t"] == x["fav"]) for x in self.mandati()], [("s20", True, True)])
        self.assertEqual(self.mandati(), [])
        self.assertTrue(app.show_detail(4)["fav"])
        self.dal_servizio({"k": "s20", "fav": -(time.time() + 5), "t": time.time() + 5})
        self.assertEqual((self.in_lista(), app.show_detail(4)["fav"]), ([], False))

    def test_cambiato_mentre_partiva_resta_da_mandare(self):
        self.scelgo(True)
        self.mandati(durante=lambda: self.scelgo(False))
        self.assertEqual(self.riga()["dirty"], 1)
        self.assertLess(self.mandati()[0]["fav"], 0)
        self.assertEqual((self.riga()["dirty"], self.mandati()), (0, []))

    def test_quello_che_non_c_e(self):
        for corpo, stato in (({"kind": "movie", "id": 99}, 404), ({"kind": "show", "id": 1}, 404), ({"kind": "x", "id": 1}, 400),
                             ({"kind": "movie", "id": "x"}, 400)):
            with self.assertRaises(HTTPException) as e:
                app.set_fav(corpo)
            self.assertEqual(e.exception.status_code, stato, corpo)


if __name__ == "__main__":
    unittest.main()
