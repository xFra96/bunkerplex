"""Connessioni al catalogo tenute pronte tra una richiesta e l'altra (vedi db).
Avvio (da server/): python -m unittest tests.test_catalogo"""
import asyncio
import gzip
import json
import os
import shutil
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class Connessioni(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows", "user_items"):
            con.execute(f"DELETE FROM {t}")
        con.executemany("INSERT INTO items(id, kind, path, title, library_id) VALUES(?, 'movie', ?, ?, ?)",
                        [(1, "/a/1.mkv", "Uno", 1), (2, "/b/2.mkv", "Due", 2)])
        con.execute("INSERT INTO user_items(user_id, item_id, position) VALUES(8, 1, 90)")
        con.commit()
        con.close()

    def titoli(self, libs=None, uid=7):
        tok = app.CURRENT.set(None if libs is None else {"id": uid, "libs": libs})
        con = app.db()
        try:
            return [(r["title"], r["position"]) for r in con.execute("SELECT * FROM items ORDER BY id")]
        finally:
            con.close()
            app.CURRENT.reset(tok)

    def test_ognuno_vede_solo_il_suo_anche_con_la_stessa_connessione(self):
        with mock.patch.object(app, "db_idle", []):
            self.assertEqual(self.titoli([1]), [("Uno", 0)])
            self.assertEqual(self.titoli([1], uid=8), [("Uno", 90)])
            self.assertEqual(self.titoli([2]), [("Due", 0)])
            self.assertEqual(self.titoli([]), [])
            self.assertEqual(self.titoli(), [("Uno", 0), ("Due", 0)])
            self.assertEqual(self.titoli([1, 2], uid=8), [("Uno", 90), ("Due", 0)])
            self.assertEqual(len(app.db_idle), 1)           # sempre la stessa

    def test_dopo_la_chiusura_non_si_usa_piu(self):
        with mock.patch.object(app, "db_idle", []):
            a = app.db(raw=True)
            a.execute("UPDATE items SET title='Perso' WHERE id=1")     # senza commit
            a.close()
            b = app.db(raw=True)                            # la stessa connessione, passata di mano
            a.close()                                       # una seconda chiusura non la toglie a chi la usa
            self.assertEqual(app.db_idle, [])
            with self.assertRaises(sqlite3.Error):
                a.execute("SELECT 1")
            self.assertEqual(b.execute("SELECT title FROM items WHERE id=1").fetchone()[0], "Uno")
            b.close()
            tante = [app.db(raw=True) for _ in range(app.DB_IDLE + 3)]
            for c in tante:
                c.close()
            self.assertEqual(len(app.db_idle), app.DB_IDLE)

    def test_letture_insieme_non_si_aspettano_a_ogni_riga(self):
        con = app.db(raw=True)
        con.executemany("INSERT INTO items(kind, path, title, library_id) VALUES('movie', ?, 'x', 3)",
                        [(f"/c/{i}.mkv",) for i in range(3000)])
        con.commit()
        con.close()
        found = []

        def leggi():
            c = app.db(raw=True)
            found.append(len([dict(r) for r in c.execute("SELECT * FROM items WHERE library_id=3")]))
            c.close()
        jobs = [threading.Thread(target=leggi) for _ in range(8)]
        t = time.monotonic()
        for j in jobs:
            j.start()
        for j in jobs:
            j.join()
        self.assertEqual(found, [3000] * 8)
        self.assertLess(time.monotonic() - t, 6)            # senza il turno: oltre 15 secondi

    def test_una_lettura_si_scorre_in_ogni_modo(self):
        con = app.db(raw=True)
        try:
            rows = con.execute("SELECT id FROM items ORDER BY id")
            self.assertEqual([rows.fetchone()["id"], [r["id"] for r in rows.fetchall()], rows.fetchone()], [1, [2], None])
            self.assertEqual([r["id"] for r in con.execute("SELECT id FROM items WHERE id > ?", (1,))], [2])
            self.assertEqual(con.execute("UPDATE items SET title='x' WHERE id=2").rowcount, 1)
        finally:
            con.close()

    def test_dopo_un_errore_si_riparte_da_connessioni_nuove(self):
        with mock.patch.object(app, "db_idle", []):
            a, b = app.db(raw=True), app.db(raw=True)
            b.close()
            try:
                with self.assertRaises(sqlite3.Error):
                    try:
                        a.execute("SELECT * FROM non_c_e")
                    finally:
                        a.close()
            finally:
                self.assertEqual(app.db_idle, [])
            self.assertEqual(self.titoli([2]), [("Due", 0)])


class Risposte(unittest.TestCase):
    """Gli elenchi lunghi partono compressi, e non ripartono se il dispositivo li ha gia'."""

    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        con.execute("DELETE FROM items")
        con.executemany("INSERT INTO items(id, kind, path, title, library_id) VALUES(?, 'movie', ?, ?, 1)",
                        [(i, f"/a/{i}.mkv", f"Film {i}") for i in range(1, 40)])
        con.commit()
        con.close()

    def chiedi(self, path, **headers):
        out = {"body": b""}

        async def send(m):
            if m["type"] == "http.response.start":
                out.update(status=m["status"], headers={k.decode(): v.decode() for k, v in m["headers"]})
            else:
                out["body"] += m.get("body", b"")

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}
        scope = {"type": "http", "method": "GET", "path": path, "raw_path": path.encode(), "root_path": "",
                 "query_string": b"", "http_version": "1.1", "scheme": "http", "server": ("127.0.0.1", 32500),
                 "client": ("127.0.0.1", 5000), "headers": [(k.replace("_", "-").encode(), v.encode()) for k, v in headers.items()]}
        asyncio.run(app.app.router(scope, receive, send))
        return out

    def test_compressa_e_solo_se_e_cambiata(self):
        r = self.chiedi("/api/libraries/1/items", accept_encoding="gzip, br")
        self.assertEqual((r["status"], r["headers"]["content-encoding"]), (200, "gzip"))
        self.assertEqual(r["headers"]["content-length"], str(len(r["body"])))
        self.assertEqual(len(json.loads(gzip.decompress(r["body"]))), 39)
        tag = r["headers"]["etag"]
        same = self.chiedi("/api/libraries/1/items", accept_encoding="gzip", if_none_match=tag)
        self.assertEqual((same["status"], same["body"]), (304, b""))
        con = app.db(raw=True)
        con.execute("UPDATE items SET title='Nuovo' WHERE id=3")
        con.commit()
        con.close()
        new = self.chiedi("/api/libraries/1/items", if_none_match=tag)
        self.assertEqual(new["status"], 200)
        self.assertIn("Nuovo", [x["title"] for x in json.loads(new["body"])])      # senza gzip se non lo chiede

    def test_elenco_leggero_e_per_titolo(self):
        con = app.db(raw=True)
        con.execute("UPDATE items SET title='alba', overview='Una trama', frc=61, frc_parts='{\"amore\": 7}' WHERE id=20")
        con.execute("UPDATE items SET title='Zorro' WHERE id=1")
        con.commit()
        con.close()
        got = json.loads(self.chiedi("/api/libraries/1/items")["body"])
        self.assertEqual((got[0]["title"], got[-1]["title"]), ("alba", "Zorro"))
        self.assertEqual(got[0]["frc"], {"value": 61})                       # i voti uno per uno solo nella scheda
        self.assertEqual([k for k, v in got[0].items() if v is None or k == "overview"], [])
        whole = json.loads(self.chiedi("/api/items/20")["body"])
        self.assertEqual((whole["overview"], whole["frc"]), ("Una trama", {"value": 61, "parts": {"amore": 7}}))

    def test_fotogramma_di_un_film_che_non_si_apre(self):
        with mock.patch.object(app, "frame_jpeg") as made, self.assertRaises(app.HTTPException) as no:
            app.thumb(2)                                                     # il file non c'e': non si prova nemmeno
        self.assertEqual(no.exception.status_code, 404)
        made.assert_not_called()

    def test_corpo_della_richiesta(self):
        async def receive():
            return {"type": "http.request", "body": b"[1]", "more_body": False}
        sent = []

        async def send(m):
            sent.append(m)
        scope = {"type": "http", "method": "POST", "path": "/api/progress/1", "raw_path": b"", "root_path": "",
                 "query_string": b"", "http_version": "1.1", "scheme": "http", "server": ("127.0.0.1", 32500),
                 "client": ("127.0.0.1", 5000), "headers": [(b"content-type", b"application/json")]}

        async def run():
            from starlette.middleware.exceptions import ExceptionMiddleware
            await ExceptionMiddleware(app.app.router)(scope, receive, send)
        asyncio.run(run())
        self.assertEqual(sent[0]["status"], 400)


class Pagine(unittest.TestCase):
    def test_un_catalogo_di_prima_passa_a_pagine_grandi(self):
        p = Path(tempfile.mkdtemp()) / "bunkerplex.db"
        con = sqlite3.connect(p)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, x TEXT)")
        con.executemany("INSERT INTO t(x) VALUES(?)", [("a" * 50,)] * 500)
        con.commit()
        self.assertEqual(con.execute("PRAGMA page_size").fetchone()[0], 4096)
        with mock.patch.object(app, "DB_PATH", p):
            app.big_pages()                                 # aperto da un altro: resta com'e'
            self.assertEqual(con.execute("SELECT COUNT(*) FROM t").fetchone()[0], 500)
            con.close()
            app.big_pages()
        con = sqlite3.connect(p)
        self.assertEqual(con.execute("PRAGMA page_size").fetchone()[0], app.DB_PAGE)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM t").fetchone()[0], 500)
        con.close()



class TitoliTolti(unittest.TestCase):
    """SQLite ridà al titolo nuovo il numero di quello appena tolto: non deve ereditarne niente."""

    def setUp(self):
        app.init_db()
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, True)
        self.con = app.db(raw=True)
        self.addCleanup(self.con.close)
        for t in ("items", "shows", "user_items", "user_shows"):
            self.con.execute(f"DELETE FROM {t}")
        self.con.commit()

    def scan(self):
        libs = [{"id": 1, "name": "Film", "folders": [str(self.root)], "owner": 7}]
        with mock.patch.object(app, "get_libraries", return_value=libs), \
                mock.patch.dict(app.config, {"libraries": libs}), \
                mock.patch.object(app, "probe", return_value={**app.UNREADABLE, "duration": 60, "vcodec": "h264"}), \
                mock.patch.object(app, "tmdb_key", return_value=""), \
                mock.patch.object(app, "queue_notice"):
            app.scan()

    def film(self, name):
        (self.root / name).write_bytes(b"x")
        os.utime(self.root / name, (1, 1))
        self.scan()
        return self.con.execute("SELECT id FROM items WHERE path LIKE ?", (f"%{name}",)).fetchone()[0]

    def test_il_film_nuovo_non_nasce_gia_visto(self):
        resta = self.film("Resta (2001).mkv")
        vecchio = self.film("Vecchio (2002).mkv")
        for n in (resta, vecchio):
            self.con.execute("INSERT INTO user_items(user_id, item_id, watched) VALUES(7, ?, 1)", (n,))
            (app.SUBS_DIR / str(n)).mkdir(parents=True, exist_ok=True)
            (app.SUBS_DIR / str(n) / "it.srt").write_text("ciao")
        self.con.commit()
        app.esub_jobs[vecchio] = "errore"
        (self.root / "Vecchio (2002).mkv").unlink()
        self.scan()
        nuovo = self.film("Nuovo (2003).mkv")
        self.assertEqual(nuovo, vecchio)
        self.assertEqual([r[0] for r in self.con.execute("SELECT item_id FROM user_items")], [resta])
        self.assertFalse((app.SUBS_DIR / str(nuovo)).exists())
        self.assertNotIn(nuovo, app.esub_jobs)
        self.assertTrue((app.SUBS_DIR / str(resta) / "it.srt").exists())


class DiscoInDifficolta(unittest.TestCase):
    """Una cartella che non si riesce a leggere non e' vuota: i suoi titoli restano in catalogo, con i loro visti."""

    def setUp(self):
        TitoliTolti.setUp(self)
        self.uno, self.due = self.root / "Uno", self.root / "Due"
        for d in (self.uno, self.due):
            d.mkdir()
            self.video(d / f"{d.name} (2001).mkv")
        self.scan()
        self.prima = self.titoli()
        self.assertEqual(len(self.prima), 2)

    def video(self, path):
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"x")
        os.utime(path, (1, 1))

    def titoli(self):
        return {os.path.basename(r["path"]): r["id"] for r in self.con.execute("SELECT id, path FROM items")}

    def scan(self, folders=None):
        libs = [{"id": 1, "name": "Film", "folders": [str(f) for f in folders or [self.root]], "owner": 7}]
        with mock.patch.object(app, "get_libraries", return_value=libs), \
                mock.patch.dict(app.config, {"libraries": libs}), \
                mock.patch.object(app, "probe", return_value={**app.UNREADABLE, "duration": 60, "vcodec": "h264"}), \
                mock.patch.object(app, "tmdb_key", return_value=""), \
                mock.patch.object(app, "queue_notice"):
            app.scan()
        self.assertEqual(app.state["message"], "")

    def test_una_cartella_non_risponde(self):
        vera = os.scandir

        def scandir(path="."):
            if str(path) == str(self.due):
                raise OSError(5, "Input/output error", str(path))
            return vera(path)
        (self.uno / "Uno (2001).mkv").unlink()
        self.video(self.uno / "Nuovo (2002).mkv")
        with mock.patch.object(os, "scandir", side_effect=scandir):
            self.scan()
        self.assertEqual(self.titoli()["Due (2001).mkv"], self.prima["Due (2001).mkv"])
        self.assertEqual(set(self.titoli()), {"Due (2001).mkv", "Nuovo (2002).mkv"})      # il resto va avanti
        # la cartella torna, e il film nel frattempo e' stato cancellato davvero
        self.video(self.due / "Altro (2003).mkv")
        (self.due / "Due (2001).mkv").unlink()
        self.scan()
        self.assertEqual(set(self.titoli()), {"Altro (2003).mkv", "Nuovo (2002).mkv"})

    def test_il_disco_torna_a_meta_del_giro(self):
        """Si stacca, il giro parte, e quando finisce il disco c'e' di nuovo."""
        for vuoto in (False, True):         # il disco che manca puo' sembrare una cartella vuota
            via = self.root / "via"
            self.due.rename(via)
            if vuoto:
                self.due.mkdir()
            vera = app.walk_videos

            def walk(root, *resto):
                yield from vera(root, *resto)
                if root == self.uno:
                    if vuoto:
                        self.due.rmdir()
                    via.rename(self.due)
            with mock.patch.object(app, "walk_videos", side_effect=walk):
                self.scan([self.due, self.uno])
            self.assertTrue((self.due / "Due (2001).mkv").exists())
            self.assertEqual(self.titoli(), self.prima)

    def test_un_collegamento_rotto_non_ferma_gli_altri(self):
        (self.uno / "A (1999).mkv").symlink_to(self.root / "non c'e'")
        self.video(self.uno / "B (2004).mkv")
        self.scan()
        self.assertEqual(set(self.titoli()), {*self.prima, "B (2004).mkv"})


class NomiColPunto(unittest.TestCase):
    def test_un_titolo_puo_cominciare_coi_puntini(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("...continuavano a chiamarlo Trinità (1971).mkv", ".45 (2006).mkv", "$9.99 (2008).mkv",
                         "...e tutti risero (1981)/film.mkv", "._Uno (2001).mkv", ".Trashes/Due (2001).mkv",
                         "$RECYCLE.BIN/Tre (2001).mkv", "@eaDir/Quattro (2001).mkv"):
                f = Path(tmp, name)
                f.parent.mkdir(exist_ok=True)
                f.touch()
            self.assertEqual({str(p.relative_to(tmp)) for p in app.walk_videos(Path(tmp))}, {
                "...continuavano a chiamarlo Trinità (1971).mkv", ".45 (2006).mkv", "$9.99 (2008).mkv",
                "...e tutti risero (1981)/film.mkv"})


class LocandinePrima(unittest.TestCase):
    """Un disco nuovo pieno di film: le locandine arrivano subito, non dopo aver letto tutti i file."""

    setUp = TitoliTolti.setUp

    def leggi(self, schede):
        fatto = []
        film = self.root / "Film (2001).mkv"
        film.write_bytes(b"x")
        os.utime(film, (1, 1))
        libs = [{"id": 1, "name": "Film", "folders": [str(self.root)], "owner": 7}]
        with mock.patch.object(app, "get_libraries", return_value=libs), \
                mock.patch.dict(app.config, {"libraries": libs}), \
                mock.patch.object(app, "tmdb_key", return_value="k"), \
                mock.patch.object(app, "fetch_cards", side_effect=lambda con: (fatto.append("locandine"), schede(con))), \
                mock.patch.object(app, "probe", side_effect=lambda path: fatto.append("file") or
                                  {**app.UNREADABLE, "duration": 60, "vcodec": "h264"}), \
                mock.patch.object(app, "fetch_details", side_effect=lambda con: fatto.append("dettagli")), \
                mock.patch.object(app, "queue_notice"):
            app.scan()
        return fatto, app.state["message"]

    def test_ordine(self):
        self.assertEqual(self.leggi(lambda con: None), (["locandine", "file", "dettagli"], ""))

    def test_senza_internet_i_file_si_leggono_lo_stesso(self):
        def cade(con):
            con.execute("UPDATE items SET title='a meta'")      # una scrittura rimasta aperta
            raise OSError("rete assente")
        fatto, messaggio = self.leggi(cade)
        self.assertEqual(fatto, ["locandine", "file"])
        self.assertIn("TMDB non raggiungibile", messaggio)
        self.assertEqual(tuple(self.con.execute("SELECT title, vcodec FROM items").fetchone()), ("Film", "h264"))


class SegnoDellePagine(unittest.TestCase):
    """«shelf» in /api/info: la pagina aperta si rilegge quando cambia."""

    def setUp(self):
        app.init_db()
        self.con = app.db(raw=True)
        self.addCleanup(self.con.close)
        for t in ("items", "shows", "user_items", "user_shows"):
            self.con.execute(f"DELETE FROM {t}")
        self.con.executemany("INSERT INTO items(id, kind, path, title, library_id, duration) VALUES(?, 'movie', ?, ?, 1, 6000)",
                             [(n, f"/a/{n}.mkv", f"Film {n}") for n in (1, 2, 3)])
        self.con.commit()

    def segno(self, uid=7):
        tok = app.CURRENT.set({"id": uid, "libs": [1]})
        try:
            return app.info()["shelf"]
        finally:
            app.CURRENT.reset(tok)

    def cambia(self, cosa, *args):
        """Prima e dopo «cosa», fatta da un altro dispositivo dello stesso account."""
        prima, tok = self.segno(), app.CURRENT.set({"id": 7, "libs": [1]})
        try:
            cosa(*args)
        finally:
            app.CURRENT.reset(tok)
        return self.segno() != prima

    def test_quando_cambia(self):
        def scelto(n, si):
            app.set_fav({"kind": "movie", "id": n, "fav": si})

        with mock.patch.object(app, "sync_soon"):
            self.assertFalse(self.cambia(lambda: None))
            self.assertTrue(self.cambia(app.save_progress, 1, 30, 6000), "iniziato")
            self.assertFalse(self.cambia(app.save_progress, 1, 40, 6000), "dieci secondi dopo")
            self.assertTrue(self.cambia(app.save_progress, 1, 400, 6000), "un altro pezzo di film")
            self.assertTrue(self.cambia(app.save_progress, 2, 30, 6000), "un altro film")
            self.assertTrue(self.cambia(app.save_progress, 1, 410, 6000), "l'ultimo guardato e' di nuovo il primo")
            self.assertTrue(self.cambia(app.save_progress, 1, 5990, 6000), "finito")
            altri = self.segno(uid=8)
            self.assertTrue(self.cambia(app.set_watched, 3, {"watched": True}), "segnato visto")
            self.assertEqual(self.segno(uid=8), altri)         # quello che guardo io non riguarda gli altri
            self.assertTrue(self.cambia(scelto, 1, True), "in «Da vedere»")
            self.assertTrue(self.cambia(lambda: (scelto(1, False), scelto(2, True))), "uno tolto e uno messo insieme")
        self.con.execute("INSERT INTO items(id, kind, path, title, library_id) VALUES(4, 'movie', '/a/4.mkv', 'Film 4', 1)")
        self.con.commit()
        self.assertNotEqual(self.segno(uid=8), altri)          # un film nuovo si'


if __name__ == "__main__":
    unittest.main()
