"""Backup dal server: la copia va nell'account cifrata, e solo il proprietario la gestisce.
Avvio (da server/): python -m unittest tests.test_backup_app"""
import base64
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
import backup  # noqa: E402

app.init_db()


class BackupApp(unittest.TestCase):
    def setUp(self):
        self.p = [mock.patch.object(app, "save_config"), mock.patch.dict(app.config, {})]
        for p in self.p:
            p.start()
        app.config[app.CRED_KEY] = {"secret": "s_" + "a" * 8 + "_" + "b" * 64, "owner": 7}

    def tearDown(self):
        for p in self.p:
            p.stop()

    def test_copia_cifrata_nell_account(self):
        sent = {}
        def call(method, path, body=None, token=None, timeout=12):
            sent.update(body)
            return {"ok": True}
        with mock.patch.object(app.accounts, "call", side_effect=call):
            self.assertTrue(app.backup_run())
        blob = backup.decrypt(sent["key"], base64.b64decode(sent["data"]))
        self.assertIn("bunkerplex.db", backup.check(blob))
        b = app.backup_info()
        self.assertTrue(b["last"] and b["cloud_last"])
        self.assertEqual(b["cloud_error"], "")

    def test_senza_internet_resta_sul_pc(self):
        with mock.patch.object(app.accounts, "call", side_effect=app.accounts.CloudOffline("no")):
            self.assertTrue(app.backup_run())
        self.assertIn("Internet", app.backup_info()["cloud_error"])
        self.assertTrue(backup.listing(app.DATA))

    def test_senza_impostazioni_non_si_riparte_come_nuovi(self):
        d = Path(tempfile.mkdtemp())
        (d / ".bunkerplex").write_text("")
        with mock.patch.object(app, "DATA", d), mock.patch.object(app, "IMG", d / "images"), \
                mock.patch.object(app, "MARKER", d / ".bunkerplex"), \
                mock.patch.object(app, "CONFIG_PATH", d / "config.json"), \
                mock.patch.dict(os.environ, {"DATA_CHECK": "1"}):
            self.assertEqual(app.data_problem(), "")             # un server nuovo non ne ha ancora
            (d / "config.json").write_bytes(bytes(300))
            self.assertIn("cartella del catalogo", app.data_problem())
            (d / "config.json").write_text("{}")
            self.assertEqual(app.data_problem(), "")

    def test_catalogo_rovinato_si_riaccende_solo_se_nessuno_guarda(self):
        class Basta(Exception):
            pass
        for rovinato, guarda, riaccende in ((True, False, 1), (True, True, 0), (False, False, 0)):
            with mock.patch.object(app, "backup_info", return_value={}), \
                    mock.patch.object(app, "backup_run", return_value=False), \
                    mock.patch.object(app.updater, "busy", return_value=guarda), \
                    mock.patch.object(backup, "sound", return_value=not rovinato), \
                    mock.patch.object(app, "backup_restart") as r, \
                    mock.patch.object(app.time, "sleep", side_effect=[None, Basta]):
                with self.assertRaises(Basta):
                    app.backup_loop()
            self.assertEqual(r.call_count, riaccende)

    def test_solo_il_proprietario(self):
        req = mock.Mock()
        req.scope = {"server": ("", 32500)}
        req.client.host = "192.168.1.9"
        with mock.patch.object(app, "server_owner", return_value=1):
            tok = app.CURRENT.set({"id": 2})
            try:
                with self.assertRaises(app.HTTPException):
                    app.backup_owner_only(req)
            finally:
                app.CURRENT.reset(tok)
            tok = app.CURRENT.set({"id": 1})
            try:
                app.backup_owner_only(req)
                req.client.host = "8.8.8.8"          # da fuori casa si vede, non si ripristina
                app.backup_owner_only(req, home=False)
                with self.assertRaises(app.HTTPException):
                    app.backup_owner_only(req)
            finally:
                app.CURRENT.reset(tok)
