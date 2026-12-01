"""Gli avvisi «aggiornamento del server» li vede solo il padrone del server."""
import unittest
from unittest import mock

import os
import tempfile

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402


class SoloProprietario(unittest.TestCase):
    def vede(self, u, owner=1):
        tok = app.CURRENT.set(u)
        try:
            with mock.patch.object(app, "server_owner", return_value=owner):
                return app.sees_updates()
        finally:
            app.CURRENT.reset(tok)

    def test_proprietario(self):
        self.assertTrue(self.vede({"id": 1}))

    def test_altri(self):
        self.assertFalse(self.vede({"id": 2}))                    # altro account di casa
        self.assertFalse(self.vede({"id": 2, "admin": True}))     # anche se amministratore
        self.assertFalse(self.vede({"id": 1, "kids": True}))      # profilo bimbi del padrone
        self.assertFalse(self.vede({"id": 5, "guest": True}))     # ospite
        self.assertFalse(self.vede({"id": 5, "friend": True}))    # amico

    def test_senza_account(self):
        self.assertTrue(self.vede(None, owner=None))
        self.assertTrue(self.vede({"id": 3}, owner=None))


if __name__ == "__main__":
    unittest.main()
