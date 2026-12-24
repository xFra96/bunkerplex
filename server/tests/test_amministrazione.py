"""Amministrazione → «Questo server»: la vede e la cambia solo chi lo gestisce.
Avvio (da server/): python -m unittest tests.test_amministrazione"""
import asyncio
import os
import tempfile
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from fastapi import HTTPException  # noqa: E402
from tests.tutto import app  # noqa: E402
from test_access import prepara  # noqa: E402


class QuestoServer(unittest.TestCase):
    def setUp(self):
        prepara()
        con = app.db(raw=True)
        con.execute("DELETE FROM user_sessions")
        self.padrone = con.execute("SELECT id FROM users").fetchone()["id"]
        self.ospite = con.execute("INSERT INTO users(name, created, cloud_id, admin, must_change, guest) VALUES('ospite', 1, 42, 0, 0, 1)").lastrowid
        app.open_session(con, self.ospite, "TV")
        con.commit()
        con.close()
        app.user_cache.clear()

    def come(self, uid, cosa, **k):
        tok = app.CURRENT.set({"id": uid, "admin": False, "guest": uid == self.ospite, "linked": True, **k})
        try:
            return asyncio.run(cosa)
        finally:
            app.CURRENT.reset(tok)

    def rifiutato(self, codice, *a, **k):
        with self.assertRaises(HTTPException) as e:
            self.come(*a, **k)
        self.assertEqual(e.exception.status_code, codice)

    def test_la_vede_solo_chi_lo_gestisce(self):
        qui = self.come(self.padrone, app.admin_overview())["server"]
        self.assertEqual([(u["id"], u["owner"], u["sessions"]) for u in qui["users"]], [(self.padrone, True, 0), (self.ospite, False, 1)])
        self.rifiutato(403, self.ospite, app.admin_overview())
        self.rifiutato(403, self.ospite, app.admin_overview(), admin=True)

    def test_si_toglie_un_ospite_ma_non_il_proprietario(self):
        self.rifiutato(400, self.padrone, app.admin_local_user_drop(self.padrone))
        self.rifiutato(400, 999, app.admin_local_user_drop(self.padrone), admin=True)
        self.come(self.padrone, app.admin_local_user_drop(self.ospite))
        self.assertEqual([u["id"] for u in self.come(self.padrone, app.admin_overview())["server"]["users"]], [self.padrone])


if __name__ == "__main__":
    unittest.main()
