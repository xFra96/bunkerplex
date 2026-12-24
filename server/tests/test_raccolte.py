"""Le raccolte cambiate dall'app: la risposta puo' perdersi per strada, e chi preme di nuovo non deve
trovarsene due uguali ne' un errore per una cosa gia' fatta.
Avvio (da server/): python -m unittest tests.test_raccolte"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from fastapi import HTTPException  # noqa: E402

from tests.tutto import app  # noqa: E402


class Raccolte(unittest.TestCase):
    def setUp(self):
        app.init_db()
        self.disco = tempfile.TemporaryDirectory()
        self.addCleanup(self.disco.cleanup)
        for nome in ("save_config", "scan_async"):
            self.metti(nome, mock.Mock())
        self.metti("folder_from_input", str)
        p = mock.patch.dict(app.config, {"libraries": []})
        p.start()
        self.addCleanup(p.stop)
        self.entra(1)

    def metti(self, nome, valore):
        p = mock.patch.object(app, nome, valore)
        p.start()
        self.addCleanup(p.stop)

    def entra(self, uid):
        libs = [x["id"] for x in app.config["libraries"] if x["owner"] == uid]
        self.addCleanup(app.CURRENT.reset, app.CURRENT.set({"id": uid, "libs": libs}))

    def cartella(self, nome):
        d = Path(self.disco.name, nome)
        d.mkdir()
        (d / "Film.mkv").touch()
        return str(d)

    def crea(self, nome, *cartelle):
        return app.libraries_create({"name": nome, "folders": list(cartelle)})

    def nomi(self):
        return [(x["name"], x["folders"]) for x in app.config["libraries"]]

    def rifiuta(self, codice, fn, *a):
        with self.assertRaises(HTTPException) as e:
            fn(*a)
        self.assertEqual(e.exception.status_code, codice)

    def test_crea_due_volte(self):
        d, e = self.cartella("D"), self.cartella("E")
        prima = self.crea("Film", d)
        dopo = self.crea(" film ", d, e)
        self.assertEqual((prima["already"], dopo["already"]), (False, True))
        self.assertEqual((dopo["id"], dopo["name"]), (prima["id"], "Film"))
        self.assertEqual(self.nomi(), [("Film", [d, e])])

    def test_ognuno_ha_le_sue(self):
        """Due account sullo stesso PC possono chiamare «Film» la propria."""
        self.crea("Film")
        self.entra(2)
        self.assertFalse(self.crea("Film")["already"])
        self.assertEqual([x["owner"] for x in app.config["libraries"]], [1, 2])

    def test_cartelle_tutte_o_nessuna(self):
        d, e = self.cartella("D"), self.cartella("E")
        serie = self.crea("Serie", e)["id"]
        self.rifiuta(409, self.crea, "Film", d, e)
        self.assertEqual(self.nomi(), [("Serie", [e])])
        film = self.crea("Film")["id"]
        self.rifiuta(409, app.libraries_add_folders, film, {"paths": [d, e]})
        self.assertEqual(self.nomi(), [("Serie", [e]), ("Film", [])])
        self.assertEqual(app.libraries_add_folders(serie, {"paths": [d, d, e]})["added"], [app.display_path(d)])

    def test_rinomina(self):
        a = self.crea("Film")["id"]
        self.crea("Serie")
        self.rifiuta(409, app.libraries_rename, a, {"name": "SERIE"})
        app.libraries_rename(a, {"name": "FILM"})
        self.assertEqual(self.nomi(), [("FILM", []), ("Serie", [])])

    def test_togli_due_volte(self):
        d = self.cartella("D")
        a, b = self.crea("Film", d)["id"], self.crea("Serie")["id"]
        app.config["libraries"][0]["missing"] = [{"display": "Z:\\Film"}]
        for _ in range(2):
            app.libraries_remove_folder(a, {"path": d})
            app.libraries_remove_missing(a, {"display": "Z:\\Film"})
            app.libraries_delete(b)
        self.assertEqual(self.nomi(), [("Film", [])])
        self.assertEqual(app.config["libraries"][0]["missing"], [])
        self.entra(2)
        self.rifiuta(403, app.libraries_delete, a)

    def test_sposta_due_volte(self):
        d, e = self.cartella("D"), self.cartella("E")
        a = self.crea("Film", d)["id"]
        for _ in range(2):
            self.assertEqual(app.libraries_relocate_folder(a, {"path": d, "to": e})["display"], app.display_path(e))
        self.assertEqual(self.nomi(), [("Film", [e])])
        self.rifiuta(404, app.libraries_relocate_folder, a, {"path": "/altro", "to": self.cartella("F")})


if __name__ == "__main__":
    unittest.main()
