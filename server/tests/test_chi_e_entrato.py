"""Condivisione e accesso → «Chi è entrato qui»: lo vede e lo cambia solo chi gestisce il server.
Avvio (da server/): python -m unittest tests.test_chi_e_entrato"""
import asyncio
import os
import tempfile
import time
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from fastapi import HTTPException  # noqa: E402
from tests.tutto import app  # noqa: E402
from test_access import prepara  # noqa: E402


class ChiEntra(unittest.TestCase):
    def setUp(self):
        prepara()
        con = app.db(raw=True)
        con.execute("DELETE FROM user_sessions")
        self.padrone = con.execute("SELECT id FROM users").fetchone()["id"]
        self.ospiti = [con.execute("INSERT INTO users(name, created, cloud_id, admin, must_change, guest, last_login) VALUES(?, 1, ?, 0, 0, 1, ?)",
                                   (n, c, quando)).lastrowid for n, c, quando in (("lea", 42, 500), ("ugo", 43, 900), ("mai", 44, None))]
        app.open_session(con, self.ospiti[0], "TV")             # lea guarda adesso, anche se e' entrata prima di ugo
        con.commit()
        con.close()
        app.user_cache.clear()

    def come(self, uid, cosa, **k):
        tok = app.CURRENT.set({"id": uid, "admin": False, "guest": uid in self.ospiti, "linked": True, **k})
        try:
            r = cosa()
            return asyncio.run(r) if asyncio.iscoroutine(r) else r
        finally:
            app.CURRENT.reset(tok)

    def rifiutato(self, codice, *a, **k):
        with self.assertRaises(HTTPException) as e:
            self.come(*a, **k)
        self.assertEqual(e.exception.status_code, codice)

    def test_il_proprietario_davanti_poi_chi_l_ha_usato_per_ultimo(self):
        r = self.come(self.padrone, app.server_users)
        self.assertEqual([(u["name"], u["owner"]) for u in r], [("anna", True), ("lea", False), ("ugo", False), ("mai", False)])
        self.assertLess(time.time() - r[1]["last"], 60)
        self.assertEqual([u["last"] for u in r[2:]], [900, 0])

    def test_un_ospite_non_lo_vede(self):
        self.rifiutato(403, self.ospiti[0], app.server_users)
        self.rifiutato(403, self.ospiti[0], app.server_users, admin=True)
        self.rifiutato(403, self.ospiti[0], lambda: app.server_user_drop(self.ospiti[1]), admin=True)

    def test_si_toglie_un_ospite_ma_non_il_proprietario(self):
        self.rifiutato(400, self.padrone, lambda: app.server_user_drop(self.padrone))
        for _ in range(2):                                      # premuto di nuovo (la risposta si era persa): e' gia' fatto
            self.assertEqual(self.come(self.padrone, lambda: app.server_user_drop(self.ospiti[0])), {"ok": True})
        self.assertEqual([u["name"] for u in self.come(self.padrone, app.server_users)], ["anna", "ugo", "mai"])


if __name__ == "__main__":
    unittest.main()
