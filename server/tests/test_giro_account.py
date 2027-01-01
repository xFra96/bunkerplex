"""Il giro col servizio account: parte quello che e' cambiato qui, si rilegge solo quello che e' cambiato
altrove, e a riposo basta la presenza (il servizio regge 100.000 chiamate al giorno, per tutti).
Avvio (da server/): python -m unittest tests.test_giro_account"""
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
from test_access import OWNER, prepara  # noqa: E402

OSPITI = (42, 43)


class Servizio:
    """Il servizio account, quanto basta: visti per account e profilo, impostazioni (vince l'ultima), e il segno di tutto il resto."""

    def __init__(self):
        self.sign, self.rows, self.calls, self.down, self.off, self.page = "segno", {}, [], "", [], 2000
        self.profiles = [{"id": 0, "name": "anna", "main": True}, {"id": 7, "name": "Leo", "main": False}]
        self.settings = {}

    def seen(self, who, key, rev):
        self.rows.setdefault(who, []).append({"k": key, "pos": 0, "w": 1, "fav": 0, "lp": rev / 1000, "t": rev / 1000, "rev": rev})

    def __call__(self, method, path, body=None, token=None, timeout=12):
        self.calls.append((method, path.split("since=")[0].rstrip("?&")))
        if self.down and self.down in path:
            raise app.accounts.CloudOffline("giu'")
        if path == "/server/heartbeat":
            top = {k: max(r["rev"] for r in rows) for k, rows in self.rows.items()}
            sign = self.sign and f"{self.sign}{sum(e['t'] for e in self.settings.values())}"
            return {"ok": True, "news": {"account": sign, "state": {str(i): top.get(i, 0) for i in [OWNER, *body["guests"]]},
                                         "off": [i for i in self.off if i in body["guests"]], "profiles": {"7": top.get("p7", 0)}}}
        if path.startswith(("/state", "/server/state")):
            who = int(path.split("user=")[1].split("&")[0]) if "user=" in path else "p7" if "profile=7" in path else OWNER
            if method == "POST":
                for r in body["rows"]:
                    self.rows.setdefault(who, []).append(dict(r, rev=int(time.time() * 1000)))
                return {"ok": True}
            since = float(path.split("since=")[1])
            rows = sorted((r for r in self.rows.get(who, []) if r["rev"] > since), key=lambda r: r["rev"])[:self.page]
            return {"rows": rows, "more": len(rows) == self.page}
        if method == "PUT":
            self.settings.update((k, e) for k, e in body["data"].items() if e["t"] > self.settings.get(k, {"t": 0})["t"])
        return {"/profiles": {"profiles": self.profiles}, "/settings": {"data": self.settings}, "/me": {"user": {"admin": False, "must_change": False}},
                "/notices": {"notices": [], "seen": []}}[path]


class Giro(unittest.TestCase):
    def setUp(self):
        prepara()
        app.account_signs.clear()
        self.s = Servizio()
        for p in (mock.patch.object(app.accounts, "call", side_effect=self.s), mock.patch.object(app, "heartbeat_body", return_value={})):
            p.start()
            self.addCleanup(p.stop)
        con = app.db(raw=True)
        for t in ("profiles", "user_items", "user_shows", "user_settings", "user_sessions", "cloud_state", "items", "notice_out"):
            con.execute(f"DELETE FROM {t}")
        self.uid = con.execute("SELECT id FROM users").fetchone()["id"]
        self.guests = [con.execute("INSERT INTO users(name, created, cloud_id, admin, must_change, guest, last_login) VALUES(?, 1, ?, 0, 0, 1, ?)",
                                   (f"ospite{c}", c, time.time())).lastrowid for c in OSPITI]
        con.executemany("INSERT INTO items(id, kind, tmdb_id, title, duration) VALUES(?, 'movie', ?, 'Film', 5400)", [(1, 501), (2, 502)])
        con.commit()
        con.close()
        app.user_cache.clear()
        self.giro()                       # il primo: rilegge tutto
        self.primo = self.s.calls
        self.s.calls = []

    def tearDown(self):
        con = app.db(raw=True)
        con.execute("DELETE FROM items")
        con.commit()
        con.close()

    def giro(self):
        app.sync_all()
        return self.s.calls

    def visto(self, uid, item=1):
        con = app.db(raw=True)
        try:
            r = con.execute("SELECT watched FROM user_items WHERE user_id=? AND item_id=?", (uid, item)).fetchone()
            return bool(r and r[0])
        finally:
            con.close()

    def test_all_inizio_legge_tutto(self):
        self.assertEqual([c for c in self.primo if c[1] in ("/me", "/settings", "/profiles", "/notices")],
                         [("GET", "/me"), ("GET", "/settings"), ("GET", "/profiles"), ("GET", "/notices")])

    def test_a_riposo_basta_la_presenza(self):
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat")])

    def test_un_film_visto_altrove_arriva_con_una_lettura(self):
        self.s.seen(OWNER, "m501", 1000)
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat"), ("GET", "/state")])
        self.assertTrue(self.visto(self.uid))
        self.s.calls.clear()
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat")])
        # Lo stesso per un profilo e per un ospite: si chiede solo di chi ha qualcosa di nuovo
        self.s.seen("p7", "m501", 2000)
        self.s.seen(43, "m502", 3000)
        self.s.calls.clear()
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat"), ("GET", "/state?profile=7"), ("GET", "/server/state?user=43")])
        self.assertEqual([self.visto(g, 2) for g in self.guests], [False, True])

    def test_tanti_visti_arrivano_tutti_una_pagina_alla_volta(self):
        # Partiti a 40 per volta, e quei 40 hanno lo stesso rev: la pagina finisce in mezzo
        self.s.page = 100
        for n in range(330):
            self.s.seen(OWNER, f"m{1000 + n}", 5000 + n // 40)
        self.giro()
        con = app.db(raw=True)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM cloud_state WHERE user_id=?", (self.uid,)).fetchone()[0], 330)
        con.close()
        self.s.calls.clear()
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat")])

    def test_visto_prima_di_avere_la_scheda(self):
        con = app.db(raw=True)
        con.execute("INSERT INTO items(id, kind, title) VALUES(3, 'movie', 'Senza scheda')")
        con.execute("INSERT INTO user_items(user_id, item_id, watched, t, dirty) VALUES(?, 3, 1, 1234, 1)", (self.uid,))
        con.commit()
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat")])
        con.execute("UPDATE items SET tmdb_id=503 WHERE id=3")
        con.commit()
        con.close()
        self.giro()
        self.assertEqual([(r["k"], r["w"], r["t"]) for r in self.s.rows[OWNER]], [("m503", 1, 1234)])
        self.giro()                       # (quello appena partito torna indietro una volta)
        self.s.calls.clear()
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat")])

    def test_raccolta_creata_senza_internet_mentre_un_altro_server_ne_cambia_una(self):
        def nomi(elenco):
            return [r["name"] for r in elenco]

        def altrove(*elenco):
            self.s.settings["libraries"] = {"v": list(elenco), "t": time.time()}
        qui = app.config["libraries"] = [{"id": 1, "name": "Film", "folders": [], "owner": self.uid}]
        self.addCleanup(app.config.pop, "libraries")
        with mock.patch.object(app, "scan_async"):
            app.push_libraries(self.uid)
            self.giro()
            # Senza Internet qui nasce «Serie»; intanto, sull'altro server, «Film» cambia nome
            qui.append({"id": 2, "name": "Serie", "folders": [], "owner": self.uid})
            app.push_libraries(self.uid)
            altrove(dict(self.s.settings["libraries"]["v"][0], name="Cinema"))
            self.giro()
            self.assertEqual(nomi(qui), ["Cinema", "Serie"])
            self.assertEqual(nomi(self.s.settings["libraries"]["v"]), ["Cinema", "Serie"])
            self.giro()
            self.s.calls.clear()
            self.assertEqual(self.giro(), [("POST", "/server/heartbeat")])
            # Ora nell'account c'e': tolta sull'altro server, se ne va anche da qui
            altrove(self.s.settings["libraries"]["v"][0])
            self.giro()
            self.assertEqual(nomi(qui), ["Cinema"])

    def test_ospite_entrato_da_piu_di_un_mese_ma_che_guarda_ancora(self):
        con = app.db(raw=True)
        app.open_session(con, self.guests[1], "TV")
        con.execute("UPDATE users SET last_login=1 WHERE guest=1")
        con.commit()
        con.close()
        self.s.seen(42, "m502", 3000)
        self.s.seen(43, "m502", 3000)
        self.giro()
        self.assertEqual([self.visto(g, 2) for g in self.guests], [False, True])

    def test_ospite_disattivato_esce_anche_da_qui(self):
        con = app.db(raw=True)
        dentro = [app.open_session(con, g, "TV") for g in self.guests]
        con.commit()
        con.close()
        self.s.off = [43]
        self.giro()
        self.assertEqual([bool(app.session_user(t)) for t in dentro], [True, False])
        self.s.calls.clear()
        with mock.patch.object(app, "set_disabled") as spento:
            self.giro()
            spento.assert_not_called()                # di lui non si chiede piu'
        # Riattivato: rientra come sempre
        con = app.db(raw=True)
        app.store_user(con, {"id": 43, "username": "ospite43", "admin": False, "must_change": False}, None, None, guest=True)
        di_nuovo = app.open_session(con, self.guests[1], "TV")
        con.commit()
        con.close()
        self.assertTrue(app.session_user(di_nuovo))

    def test_ingresso_fermo_da_tre_mesi_si_toglie(self):
        con = app.db(raw=True)
        fermo, usato = [app.open_session(con, g, "TV") for g in self.guests]
        giorni = 86400
        con.execute("UPDATE user_sessions SET created=1, last_seen=? WHERE token=?", (app.time.time() - 91 * giorni, app.token_hash(fermo)))
        con.execute("UPDATE user_sessions SET created=1, last_seen=? WHERE token=?", (app.time.time() - 80 * giorni, app.token_hash(usato)))
        con.commit()
        nuovo = app.open_session(con, self.uid, "PC")
        con.commit()
        con.close()
        self.assertEqual([bool(app.session_user(t)) for t in (fermo, usato, nuovo)], [False, True, True])

    def test_proprietario_disattivato_esce_e_poi_rientra(self):
        con = app.db(raw=True)
        dentro = app.open_session(con, self.uid, "PC")
        con.commit()
        con.close()
        self.assertTrue(app.session_user(dentro))
        with mock.patch.object(app.accounts, "call", side_effect=app.accounts.CloudError(403, "L'account del proprietario è disattivato")):
            app.sync_all()
        self.assertFalse(app.session_user(dentro))
        app.account_signs.clear()
        self.giro()                                   # riattivato
        con = app.db(raw=True)
        self.assertEqual(con.execute("SELECT disabled FROM users WHERE id=?", (self.uid,)).fetchone()[0], 0)
        con.close()

    def test_account_cambiato_si_rilegge(self):
        self.s.sign = "altro"
        self.s.profiles[1]["name"] = "Leonardo"
        self.assertEqual([p for _, p in self.giro()], ["/server/heartbeat", "/me", "/settings", "/profiles", "/notices"])
        con = app.db(raw=True)
        self.assertEqual(con.execute("SELECT name FROM profiles").fetchone()[0], "Leonardo")
        con.close()

    def test_rete_caduta_a_meta_si_riprende_da_li(self):
        self.s.sign, self.s.down = "altro", "/profiles"
        self.giro()
        self.assertFalse(app.cloud_link["online"])
        self.s.calls, self.s.down = [], ""
        self.assertIn(("GET", "/profiles"), self.giro())
        self.assertTrue(app.cloud_link["online"])

    def test_risposta_persa_l_avviso_riparte_e_si_riconosce(self):
        vero, sent = self.s, []

        def call(method, path, body=None, *a, **k):
            if (method, path) != ("POST", "/notices"):
                return vero(method, path, body, *a, **k)
            sent.append(body)
            if len(sent) == 1:
                raise app.accounts.CloudOffline("risposta persa")
            return {"ok": True, "sent": 0}
        app.queue_notice(self.uid, {"title": "Nuovo film", "body": "Dune"})
        with mock.patch.object(app.accounts, "call", side_effect=call):
            self.giro()
            self.giro()
            self.giro()
        self.assertEqual(len(sent), 2)                 # arrivata la risposta, non si manda piu'
        self.assertEqual(sent[0], sent[1])
        self.assertEqual((sent[0]["title"], bool(sent[0]["ref"])), ("Nuovo film", True))

    def test_servizio_di_prima_si_rilegge_tutto(self):
        vero = self.s
        with mock.patch.object(app.accounts, "call", side_effect=lambda m, p, *a, **k: {"ok": True} if p == "/server/heartbeat" else vero(m, p, *a, **k)):
            self.assertEqual(len(self.giro()), 4 + 2 + len(OSPITI))          # account, visti (suoi e di Leo), ospiti

    def test_mentre_si_guarda_il_giro_non_parte_a_ogni_punto_di_ripresa(self):
        u = {"id": self.uid, "libs": [0], "linked": True, "cloud_id": OWNER}
        con = app.db(raw=True)
        con.execute("UPDATE items SET library_id=0")
        con.commit()
        con.close()
        app.sync_wake.clear()
        tok = app.CURRENT.set(u)
        try:
            with mock.patch.object(app, "activity_push"):
                app.save_progress(1, 600, 5400)
                self.assertFalse(app.sync_wake.is_set())
                app.save_progress(1, 5300, 5400)                 # finito: lo si dice subito, una volta
                self.assertTrue(app.sync_wake.is_set())
                app.sync_wake.clear()
                app.save_progress(1, 5310, 5400)
                self.assertFalse(app.sync_wake.is_set())
        finally:
            app.CURRENT.reset(tok)
        self.assertEqual(self.giro(), [("POST", "/server/heartbeat"), ("POST", "/state")])
        self.assertEqual(self.s.rows[OWNER][-1]["w"], 1)


if __name__ == "__main__":
    unittest.main()
