"""Il server e' sempre raggiungibile dal proprietario (in casa e fuori) e, se condivide,
dagli amici: un solo interruttore. Avvio (da server/): python -m unittest tests.test_sempre_raggiungibile"""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402


class SempreRaggiungibile(unittest.TestCase):
    def setUp(self):
        self.cfg = mock.patch.dict(app.config, {"share": {}, "public": {}})
        self.cfg.start()
        self.addCleanup(self.cfg.stop)

    def linked(self, ids):
        return mock.patch.object(app, "linked_ids", return_value=ids)

    def test_indirizzo_pubblico_sempre_con_un_account(self):
        with self.linked([1]):
            self.assertTrue(app.public_wanted())
        with self.linked([]):
            self.assertFalse(app.public_wanted())

    def test_si_spegne_solo_dall_ambiente(self):
        with self.linked([1]), mock.patch.dict(os.environ, {"BUNKERPLEX_PUBLIC": "0"}):
            self.assertFalse(app.public_wanted())

    def test_i_tuoi_pc_sempre(self):
        with mock.patch.object(app, "user_setting", return_value=False):
            self.assertTrue(app.self_reach(1))
        with self.linked([1]):
            self.assertTrue(app.self_wanted())

    def test_un_solo_interruttore_per_gli_amici(self):
        with self.linked([1, 2]), mock.patch.object(app, "friends_shared", side_effect=lambda u: u == 2):
            self.assertTrue(app.share_on())
        with self.linked([1, 2]), mock.patch.object(app, "friends_shared", return_value=False):
            self.assertFalse(app.share_on())
        app.config["share"] = {"on": True}       # vecchi collegamenti con password
        with self.linked([]):
            self.assertTrue(app.share_on())


if __name__ == "__main__":
    unittest.main()
