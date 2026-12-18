"""Il server e' sempre raggiungibile dal proprietario (in casa e fuori) e, se condivide,
dagli altri utenti: un solo interruttore. Avvio (da server/): python -m unittest tests.test_sempre_raggiungibile"""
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

    def test_un_solo_interruttore_per_gli_altri_utenti(self):
        with mock.patch.object(app, "friends_shared", return_value=True):
            self.assertTrue(app.heartbeat_body(1)["friends"])
        with mock.patch.object(app, "friends_shared", return_value=False):
            self.assertFalse(app.heartbeat_body(1)["friends"])

    def test_indirizzo_di_casa_diretto(self):
        with mock.patch.dict(app.lan, {"ip": "192.168.1.5"}), mock.patch.dict(os.environ, {"BUNKERPLEX_LAN_IP": ""}):
            self.assertEqual(app.heartbeat_body(1)["lan"], "http://192.168.1.5:32500")


if __name__ == "__main__":
    unittest.main()
