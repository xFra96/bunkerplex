"""Chi e' il padrone del server (aggiornamenti, backup, registro dei video), chi lo gestisce
(impostazioni) e chi guarda soltanto."""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class ChiComanda(unittest.TestCase):
    def ruoli(self, u, owner=1):
        with mock.patch.object(app, "server_owner", return_value=owner):
            return app.is_owner(u), app.is_manager(u)

    def test_proprietario(self):
        self.assertEqual(self.ruoli({"id": 1}), (True, True))

    def test_amministratore(self):
        self.assertEqual(self.ruoli({"id": 2, "admin": True}), (False, True))

    def test_altri(self):
        self.assertEqual(self.ruoli({"id": 2}), (False, False))      # altro account di casa
        self.assertEqual(self.ruoli(None), (False, False))

    def test_chi_guarda_soltanto(self):
        self.assertEqual(self.ruoli({"id": 5, "guest": True}), (False, False))
        self.assertEqual(self.ruoli({"id": 5, "guest": True, "admin": True}), (False, False))
        self.assertEqual(self.ruoli({"id": 1, "home": True}), (False, False))    # da casa, senza Internet

    def test_server_ancora_di_nessuno(self):
        self.assertEqual(self.ruoli({"id": 3}, owner=None), (True, True))


if __name__ == "__main__":
    unittest.main()
