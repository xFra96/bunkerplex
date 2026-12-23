"""Spazio dei dischi nella presenza (avviso «disco quasi pieno» del servizio account).
Avvio (da server/): python -m unittest tests.test_salute_dischi"""
import collections
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

Uso = collections.namedtuple("Uso", "total used free")


class Dischi(unittest.TestCase):
    def test_un_disco_una_volta_e_nomi(self):
        spazio = {"/host/g/Film": Uso(4000, 3900, 100), "/host/g/Serie": Uso(4000, 3900, 100),
                  "/host/d/Video": Uso(2000, 1000, 1000), "/host/e/Vecchio": Uso(1000, 0, 1000),
                  str(app.DATA): Uso(500, 100, 400)}
        libs = [{"id": 1, "folders": ["/host/g/Film", "/host/d/Video"]}, {"id": 2, "folders": ["/host/g/Serie", "/host/e/Vecchio"]}]
        with mock.patch.dict(app.config, {"libraries": libs}), \
                mock.patch.object(app, "offline_roots", return_value=["/host/e/Vecchio"]), \
                mock.patch.object(app.shutil, "disk_usage", side_effect=lambda p: spazio[p]):
            out = app.disk_report()
        self.assertEqual([(d["name"], d["free"], d["total"]) for d in out],
                         [("G:", 100, 4000), ("D:", 1000, 2000), ("di BunkerPlex", 400, 500)])

    def test_disco_illeggibile_saltato(self):
        def uso(p):
            raise OSError("no")
        with mock.patch.dict(app.config, {"libraries": [{"id": 1, "folders": ["/host/z/X"]}]}), \
                mock.patch.object(app, "offline_roots", return_value=[]), \
                mock.patch.object(app.shutil, "disk_usage", side_effect=uso):
            self.assertEqual(app.disk_report(), [])


if __name__ == "__main__":
    unittest.main()
