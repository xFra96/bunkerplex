"""Il server e' raggiungibile dal proprietario (in casa e fuori) e, se condivide,
dagli altri utenti: un solo interruttore. Il Funnel si accende solo quando serve. Avvio (da server/): python -m unittest tests.test_sempre_raggiungibile"""
import asyncio
import os
import tempfile
import time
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

    def test_funnel_solo_quando_serve(self):
        with self.linked([1]), mock.patch.dict(app.public, {"on": True, "until": 0.0}):
            self.assertTrue(app.public_allowed())
            self.assertFalse(app.public_wanted())        # nessuno l'ha chiesto
            app.public_need(60)
            self.assertTrue(app.public_wanted())
        with self.linked([]), mock.patch.dict(app.public, {"until": time.time() + 60}):
            self.assertFalse(app.public_wanted())        # senza account mai

    def test_visita_da_fuori_lo_tiene_acceso(self):
        with mock.patch.dict(app.public, {"on": True, "until": 0.0}):
            mw = app.SmallAndFast(lambda *a: None)
            mw.gzip = mw.inner = self._noop
            asyncio.run(mw({"type": "http", "path": "/api/info", "headers": [], "server": ("127.0.0.1", app.PUBLIC_PORT)}, None, None))
            self.assertGreater(app.public["until"], time.time() + app.PUBLIC_IDLE - 5)

    @staticmethod
    async def _noop(*a):
        return None

    def test_si_spegne_solo_dall_ambiente(self):
        with self.linked([1]), mock.patch.dict(os.environ, {"BUNKERPLEX_PUBLIC": "0"}), \
                mock.patch.dict(app.public, {"until": time.time() + 60}):
            self.assertFalse(app.public_wanted())

    def test_un_solo_interruttore_per_gli_altri_utenti(self):
        with mock.patch.object(app, "friends_shared", return_value=True):
            self.assertTrue(app.heartbeat_body(1)["friends"])
        with mock.patch.object(app, "friends_shared", return_value=False):
            self.assertFalse(app.heartbeat_body(1)["friends"])

    def test_indirizzo_di_casa_diretto(self):
        with mock.patch.dict(app.lan, {"ip": "192.168.1.5"}), mock.patch.dict(os.environ, {"BUNKERPLEX_LAN_IP": ""}), \
                mock.patch.object(app, "friends_shared", return_value=False):
            self.assertEqual(app.heartbeat_body(1)["lan"], "http://192.168.1.5:32500")


if __name__ == "__main__":
    unittest.main()
