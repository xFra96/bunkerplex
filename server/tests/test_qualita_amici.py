"""La qualita' dei video per gli amici la decide chi condivide (Francesco 09/12).
Avvio (da server/): python -m unittest tests.test_qualita_amici"""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

OSPITE = {"id": 5, "guest": True, "linked": True, "libs": []}
MIO = {"id": 1, "linked": True, "libs": []}


def film(w, h):
    return {"width": w, "height": h}


class Tetto(unittest.TestCase):
    def setUp(self):
        self.cfg = mock.patch.dict(app.config, {}, clear=False)
        self.cfg.start()
        app.config.pop("guest_quality", None)

    def tearDown(self):
        self.cfg.stop()

    def test_predefinito_1080_solo_per_ospiti(self):
        self.assertEqual(app.guest_quality(), "1080")
        self.assertEqual(app.guest_cap_height(OSPITE), 1080)
        self.assertEqual(app.guest_cap_height(MIO), 0)

    def test_originale_niente_tetto(self):
        app.config["guest_quality"] = "orig"
        self.assertEqual(app.guest_cap_height(OSPITE), 0)

    def test_valore_strano_torna_1080(self):
        app.config["guest_quality"] = "8K"
        self.assertEqual(app.guest_quality(), "1080")

    def test_4k_convertito_per_ospite(self):
        app.config["guest_quality"] = "720"
        tok = app.CURRENT.set(OSPITE)
        try:
            out = app.guest_cap({"quality": "4K", "browser_direct": True, "url": "/x"}, film(3840, 2160))
        finally:
            app.CURRENT.reset(tok)
        self.assertEqual(out["quality"], "720p")
        self.assertFalse(out["browser_direct"])
        self.assertEqual(out["url"], "/api/friend/convert")

    def test_sotto_il_tetto_resta_com_e(self):
        tok = app.CURRENT.set(OSPITE)
        try:
            out = app.guest_cap({"quality": "720p", "url": "/x"}, film(1280, 720))
        finally:
            app.CURRENT.reset(tok)
        self.assertEqual(out["url"], "/x")

    def test_proprietario_mai_toccato(self):
        tok = app.CURRENT.set(MIO)
        try:
            out = app.guest_cap({"quality": "4K", "url": "/x"}, film(3840, 2160))
        finally:
            app.CURRENT.reset(tok)
        self.assertEqual(out["url"], "/x")


if __name__ == "__main__":
    unittest.main()
