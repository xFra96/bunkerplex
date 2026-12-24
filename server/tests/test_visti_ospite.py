"""Visti e ripresa di un ospite: dal server dell'amico al suo account (Francesco 09/12).
Avvio (da server/): python -m unittest tests.test_visti_ospite"""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class Percorsi(unittest.TestCase):
    def test_account_e_profili(self):
        self.assertEqual(app.state_path(None), "/state")
        self.assertEqual(app.state_path(7), "/state?profile=7")

    def test_ospite_passa_dalla_credenziale_del_server(self):
        self.assertEqual(app.state_path(None, 42), "/server/state?user=42")
        self.assertEqual(app.state_path(3, 42), "/server/state?user=42&profile=3")

    def test_sync_ospite_legge_e_scrive_nel_suo_account(self):
        chiamate = []

        def finto(method, path, body=None, token=None, timeout=12):
            chiamate.append((method, path, token))
            return {"rows": [], "more": False}

        with mock.patch.object(app.accounts, "call", finto), \
                mock.patch.object(app, "push_state", lambda uid, tok, profile=None, guest=None:
                                  finto("POST", app.state_path(profile, guest), {}, tok)), \
                mock.patch.object(app, "pull_state", lambda uid, tok, profile=None, guest=None, there=None:
                                  finto("GET", app.state_path(profile, guest), None, tok)), \
                mock.patch.object(app, "apply_cloud_state", lambda uid: None):
            app.sync_state(5, "segreto", None, guest=42)
        self.assertEqual(chiamate, [("POST", "/server/state?user=42", "segreto"),
                                    ("GET", "/server/state?user=42", "segreto")])


if __name__ == "__main__":
    unittest.main()
