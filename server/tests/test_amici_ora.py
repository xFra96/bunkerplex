"""Gli amici vedono cosa stai guardando adesso (se mostrarlo lo decide il servizio account).
Avvio (da server/): python -m unittest tests.test_amici_ora"""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def come(uid, sid=None, libs=()):
    u = {"id": uid, "sid": sid or uid, "linked": True, "libs": list(libs)}
    return app.CURRENT.set(u)


def gioca(uid, what, pos, dur=3600, ended=False, sid=None):
    tok = come(uid, sid)
    try:
        app.note_playing(what, pos, dur, ended)
    finally:
        app.CURRENT.reset(tok)


FILM = {"id": 7, "kind": "movie", "title": "Il sorpasso", "year": 1962, "show": "", "season": None, "episode": None}
EPISODIO = {"id": 9, "kind": "episode", "title": "Pilota", "year": None, "show": "Boris", "season": 1, "episode": 1}


class OraInOnda(unittest.TestCase):
    def setUp(self):
        app.now_playing.clear()

    def test_cosa_guarda_e_pausa(self):
        gioca(5, FILM, 100)
        w = app.activity_entries(5)
        self.assertEqual(len(w), 1)
        self.assertEqual((w[0]["title"], w[0]["year"], w[0]["paused"]), ("Il sorpasso", 1962, False))
        gioca(5, FILM, 100.4)                     # punto fermo: in pausa
        self.assertTrue(app.activity_entries(5)[0]["paused"])
        gioca(5, FILM, 110)
        self.assertFalse(app.activity_entries(5)[0]["paused"])

    def test_solo_il_suo_account_e_i_profili(self):
        gioca(5, FILM, 100)
        gioca(5, EPISODIO, 50, sid=-2)            # un altro profilo dello stesso account
        gioca(6, FILM, 100)
        self.assertEqual(len(app.activity_entries(5)), 2)
        self.assertEqual(len(app.activity_entries(6)), 1)
        self.assertEqual(app.activity_entries(8), [])

    def test_finito_o_silenzio(self):
        gioca(5, FILM, 100)
        gioca(5, FILM, 3500, ended=True)
        self.assertEqual(app.activity_entries(5), [])
        gioca(5, FILM, 100)
        with mock.patch.object(app.time, "time", return_value=app.time.time() + app.NOW_SECONDS + 1):
            self.assertEqual(app.activity_entries(5), [])


class NelServizio(unittest.TestCase):
    """Il server dice al servizio account cosa si guarda (lo vedono gli amici dell'account)."""

    def setUp(self):
        app.now_playing.clear()
        app.activity_sent.clear()
        self.mandati = []
        for name, fn in (("server_cred", lambda: {"secret": "s_x"}), ("cloud_id_of", lambda uid: 100 + uid)):
            p = mock.patch.object(app, name, fn)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(app.accounts, "call", lambda m, path, body, tok: self.mandati.append((path, body)))
        p.start()
        self.addCleanup(p.stop)
        p = mock.patch.object(app.threading, "Thread", lambda target, args, daemon: mock.Mock(start=lambda: target(*args)))
        p.start()
        self.addCleanup(p.stop)

    def test_manda_id_tmdb_e_generi_per_le_statistiche(self):
        gioca(5, dict(EPISODIO, tmdb=4607, genres=["Commedia", "Dramma"]), 100)
        w = self.mandati[0][1]["now"][0]
        self.assertEqual((w["tmdb"], w["genres"]), (4607, ["Commedia", "Dramma"]))
        self.assertNotIn("id", w)

    def test_manda_quando_cambia_e_quando_smette(self):
        gioca(5, EPISODIO, 100)
        self.assertEqual(len(self.mandati), 1)
        path, body = self.mandati[0]
        self.assertEqual((path, body["user"], body["now"][0]["show"], body["now"][0]["season"]), ("/server/activity", 105, "Boris", 1))
        self.assertNotIn("id", body["now"][0])            # niente id del titolo: e' testo per gli amici
        gioca(5, EPISODIO, 110)                            # stessa cosa poco dopo: niente
        self.assertEqual(len(self.mandati), 1)
        gioca(5, EPISODIO, 110.2)                          # in pausa: si manda
        self.assertEqual(len(self.mandati), 2)
        self.assertTrue(self.mandati[1][1]["now"][0]["paused"])
        gioca(5, EPISODIO, 120, ended=True)                # finito: lista vuota
        self.assertEqual(self.mandati[-1][1]["now"], [])
        n = len(self.mandati)
        gioca(5, EPISODIO, 120, ended=True)
        self.assertEqual(len(self.mandati), n)


if __name__ == "__main__":
    unittest.main()
