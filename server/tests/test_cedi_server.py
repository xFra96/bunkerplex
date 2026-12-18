"""Cedere un server: confermato dall'email del proprietario, il servizio risponde 410
e il server esce dall'account, torna all'adozione e il nuovo padrone prende le raccolte.
Avvio (da server/): python -m unittest tests.test_cedi_server"""
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import accounts  # noqa: E402
import app  # noqa: E402

app.init_db()


class Cedi(unittest.TestCase):
    def setUp(self):
        self.p = [mock.patch.object(app, "save_config"),
                  mock.patch.dict(app.config, {"libraries": [{"id": 1, "name": "Film", "folders": [], "owner": 1,
                                                              "sync_id": "x", "synced": True}]})]
        for p in self.p:
            p.start()
        app.config[app.CRED_KEY] = {"secret": "s_" + "a" * 8 + "_" + "b" * 64, "owner": 7, "owner_name": "Vecchio"}
        con = app.db(raw=True)
        con.execute("DELETE FROM users")
        con.execute("INSERT INTO users(id, name, admin, must_change, cloud_id, created, last_login, guest) "
                    "VALUES(1,'Vecchio',0,0,7,?,?,0)", (time.time(), time.time()))
        con.execute("INSERT INTO users(id, name, admin, must_change, cloud_id, created, last_login, guest) "
                    "VALUES(2,'Amico',0,0,9,?,?,1)", (time.time(), time.time()))
        con.commit()
        con.close()

    def tearDown(self):
        for p in self.p:
            p.stop()
        app.config.pop(app.CRED_KEY, None)

    def utenti(self):
        con = app.db(raw=True)
        try:
            return con.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        finally:
            con.close()

    def test_410_sgancia_il_server(self):
        err = accounts.CloudError(410, "ceduto")
        with mock.patch.dict(app.cloud_v2, {"on": True}), mock.patch.object(app, "server_owner", return_value=1), \
                mock.patch.object(app, "cloud_id_of", return_value=7), \
                mock.patch.object(app, "heartbeat_body", return_value={}), \
                mock.patch.object(app, "heartbeat", side_effect=err):
            self.assertTrue(app.publish_presence(1, None))
        self.assertIsNone(app.server_cred())
        self.assertEqual(self.utenti(), 0)
        self.assertTrue(app.claim_info()["need"])
        lib = app.config["libraries"][0]
        self.assertNotIn("owner", lib)
        self.assertNotIn("sync_id", lib)

    def test_il_nuovo_padrone_prende_le_raccolte(self):
        app.release_local()
        app.config[app.CRED_KEY] = {"secret": "s_" + "a" * 8 + "_" + "c" * 64, "owner": 11, "owner_name": "Nuovo"}
        with mock.patch.object(app, "adopt_legacy"):
            uid = app.ensure_cred_owner()
        self.assertEqual(app.config["libraries"][0]["owner"], uid)


if __name__ == "__main__":
    unittest.main()
