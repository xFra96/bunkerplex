"""Chi segna un film visto non aspetta i lavori lunghi: mentre il server aspetta la rete, un disco o ffmpeg,
nel catalogo non ci sono scritture aperte (se ne fa una per volta) e config_lock e' libero.
Avvio (da server/): python -m unittest tests.test_catalogo_libero"""
import datetime
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

IERI = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
DOMANI = (datetime.date.today() + datetime.timedelta(days=1)).isoformat()


def finto_tmdb(path, _key=None, **params):
    parts = path.strip("/").split("/")
    if path.endswith("/changes"):
        return {"results": [{"id": 100}, {"id": 200}], "total_pages": 1}
    if parts[0] == "movie":
        return {"id": int(parts[1]), "title": "Un film", "release_date": "2001-05-06", "poster_path": "/p.jpg",
                "backdrop_path": "/b.jpg", "belongs_to_collection": {"id": 10, "name": "Una saga"}}
    if parts[0] == "collection":
        return {"name": "Una saga", "parts": [{"id": 100, "title": "Un film", "release_date": "2001-05-06"},
                                              {"id": 101, "title": "Un altro", "release_date": IERI}]}
    if len(parts) == 2:
        return {"id": int(parts[1]), "name": "Una serie", "status": "Returning Series", "poster_path": "/p.jpg",
                "backdrop_path": "/b.jpg", "first_air_date": "2001-05-06",
                "last_episode_to_air": {"season_number": 1, "episode_number": 3, "air_date": IERI}}
    return {"episodes": [{"id": 900 + n, "episode_number": n, "name": f"Titolo {n}", "still_path": f"/{n}.jpg",
                          "air_date": IERI} for n in (1, 2, 3)]}


class Libero(unittest.TestCase):
    def setUp(self):
        app.init_db()
        self.con = app.db(raw=True)
        for t in ("items", "shows", "collections", "aliases", "release_alerts", "user_items", "user_shows",
                  "profiles", "user_settings"):
            self.con.execute(f"DELETE FROM {t}")
        self.con.commit()
        self.addCleanup(self.con.close)
        self.chiusi, self.attese = set(), 0
        self.finto("tmdb", finto_tmdb)
        self.finto("fetch_image", lambda path, size: path and f"{size}{path}".replace("/", "_"))
        self.metti("save_config", mock.Mock())
        self.metti("scan_async", mock.Mock())

    def metti(self, nome, valore):
        p = mock.patch.object(app, nome, valore)
        p.start()
        self.addCleanup(p.stop)

    def raccolte(self, *raccolte):
        p = mock.patch.dict(app.config, {"libraries": list(raccolte)})
        p.start()
        self.addCleanup(p.stop)

    def finto(self, nome, risposta):
        """Al posto di una cosa che si fa aspettare: guarda se intanto un altro potrebbe scrivere."""
        def attesa(*args, **kw):
            self.guarda(nome)
            return risposta(*args, **kw)
        self.metti(nome, attesa)

    def guarda(self, nome):
        def altro():
            con = sqlite3.connect(app.DB_PATH, timeout=0)
            try:
                con.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError:
                self.chiusi.add((nome, "catalogo"))
            finally:
                con.close()
            if app.config_lock.acquire(blocking=False):
                app.config_lock.release()
            else:
                self.chiusi.add((nome, "impostazioni"))
        t = threading.Thread(target=altro)
        t.start()
        t.join()
        self.attese += 1

    def tearDown(self):
        self.assertEqual(self.chiusi, set())
        self.assertGreater(self.attese, 0, "la prova non ha aspettato niente")

    def riga(self, sql, *args):
        r = self.con.execute(sql, args).fetchone()
        return tuple(r) if r else None


class Schede(Libero):
    def setUp(self):
        super().setUp()
        self.con.execute("INSERT INTO items(id, kind, path, title, tmdb_id, poster_pick) "
                         "VALUES(1, 'movie', '/x/a.mkv', 'A', 100, '/mia.jpg')")
        self.con.execute("INSERT INTO shows(id, folder, title, tmdb_id, poster_pick, library_id) "
                         "VALUES(1, '/x/s', 'S', 200, '/mia.jpg', 1)")
        self.con.executemany("INSERT INTO items(id, kind, path, show_id, season, episode) VALUES(?, 'episode', ?, 1, 1, ?)",
                             [(10 + n, f"/x/s/{n}.mkv", n) for n in (1, 2)])
        self.con.commit()

    def test_film_e_serie(self):
        for tabella, scheda in (("items", app.apply_movie), ("shows", app.apply_show)):
            scheda(self.con, 1, 100 if tabella == "items" else 200)
            self.con.commit()
            campi = f"SELECT poster, backdrop, poster_pick FROM {tabella} WHERE id=1"
            self.assertEqual(self.riga(campi), ("w500_mia.jpg", "w1280_b.jpg", "/mia.jpg"))
            scheda(self.con, 1, 300)     # era un altro titolo: la locandina scelta a mano non vale piu'
            self.con.commit()
            self.assertEqual(self.riga(campi), ("w500_p.jpg", "w1280_b.jpg", None))
            self.con.execute(f"UPDATE {tabella} SET poster='local_1.jpg' WHERE id=1")
            self.con.commit()
            scheda(self.con, 1, 300)     # quella accanto al file resta
            self.con.commit()
            self.assertEqual(self.riga(campi)[0], "local_1.jpg")

    def test_episodi(self):
        app.enrich_episodes(self.con, self.con.execute("SELECT * FROM shows").fetchone())
        self.assertEqual([tuple(r) for r in self.con.execute(
            "SELECT title, poster, tmdb_id, meta_done FROM items WHERE kind='episode' ORDER BY episode")],
            [("Titolo 1", "w300_1.jpg", 901, 1), ("Titolo 2", "w300_2.jpg", 902, 1)])

    def test_schede_cambiate(self):
        with mock.patch.dict(app.config, {"tmdb_changes_at": 0}):
            self.con.execute("UPDATE items SET meta_done=1, meta_at=5 WHERE id=1")
            self.con.execute("UPDATE shows SET meta_done=1, meta_at=5")
            self.con.commit()
            app.tmdb_changes(self.con, time.time())
        self.assertEqual(self.riga("SELECT meta_at FROM items WHERE id=1") + self.riga("SELECT meta_at FROM shows"), (0, 0))

    def test_uscite(self):
        self.con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id) VALUES(2, '/x/t', 'T', 201, 1)")
        self.con.execute("INSERT INTO items(kind, path, show_id, season, episode) VALUES('episode', '/x/t/1.mkv', 2, 1, 1)")
        self.con.execute("INSERT INTO collections(id, name, parts, updated) VALUES(10, 'Una saga', '[]', 0)")
        self.con.execute("INSERT INTO collections(id, name, parts, updated) VALUES(11, 'Un''altra', '[]', 0)")
        self.con.executemany("INSERT INTO items(kind, path, tmdb_id, collection_id, library_id) VALUES('movie', ?, ?, ?, 1)",
                             [("/x/b.mkv", 100, 10), ("/x/c.mkv", 102, 11)])
        self.con.commit()
        self.metti("tmdb_key", lambda: "k")
        self.raccolte({"id": 1, "name": "x", "folders": ["/x"], "owner": 7})
        app.releases_check(notify=False)
        self.assertEqual(self.riga("SELECT COUNT(*) FROM release_alerts WHERE k LIKE 'tv:%'"), (6,))
        self.assertEqual(self.riga("SELECT COUNT(*) FROM release_alerts WHERE k='movie:101:out'"), (1,))
        self.assertEqual(self.riga("SELECT status, last_air FROM shows WHERE id=1"), ("Returning Series", None))

    def test_sigle(self):
        """Il capitolo «Recap» si salva subito, e cercare il resto nel video dura minuti."""
        self.metti("file_tracks", lambda r, kind: [(1, 40, "Recap")])

        def attesa(*args, **kw):
            self.guarda("look_back")
            return 0, "n" * 1150 + "c" * 50
        with tempfile.TemporaryDirectory() as tmp:
            for n in (1, 2):
                Path(tmp, f"{n}.mkv").touch()
                self.con.execute("UPDATE items SET path=?, duration=2400 WHERE id=?", (f"{tmp}/{n}.mkv", 10 + n))
            self.con.commit()
            second = self.con.execute("SELECT * FROM items WHERE id=12").fetchone()
            with mock.patch.object(app.sigle, "look_back", attesa):
                self.assertTrue(app.sigle_episode(self.con, second, False))
        self.assertEqual(self.riga("SELECT recap_s, recap_e, credits_s FROM items WHERE id=12"), (0, 39, 2300))


class Account(Libero):
    def servizio(self, risposta):
        def attesa(*args, **kw):
            self.guarda(args[:2])
            return risposta(*args)
        p = mock.patch.object(app.accounts, "call", attesa)
        p.start()
        self.addCleanup(p.stop)

    def test_visti(self):
        mandati = []
        self.servizio(lambda metodo, dove, dati, gettone: mandati.append(dati["rows"]) or {})
        self.con.execute("INSERT INTO items(id, kind, path, tmdb_id) VALUES(1, 'movie', '/x/a.mkv', 100)")
        self.con.execute("INSERT INTO user_items(user_id, item_id, watched, t, dirty) VALUES(7, 1, 1, 5, 1)")
        self.con.execute("INSERT INTO user_items(user_id, item_id, watched, t, dirty) VALUES(7, 99, 1, 5, 1)")
        self.con.commit()
        app.push_state(7, "x")
        self.assertEqual([r["k"] for r in mandati[0]], ["m100"])      # il 99 non e' piu' in catalogo
        self.assertEqual(self.riga("SELECT dirty FROM user_items WHERE item_id=1"), (0,))

    def test_profili(self):
        def servizio(metodo, dove, dati=None, gettone=None):
            if metodo == "GET":
                return {"profiles": [{"id": 50, "main": True, "name": "Io", "avatar": "a", "color": "", "pin": True}]}
            return {"profile": dict(dati, id=60 + len(dati["name"]))}
        self.servizio(servizio)
        self.con.execute("INSERT OR REPLACE INTO users(id, name) VALUES(7, 'io')")
        self.con.executemany("INSERT INTO profiles(id, user_id, name, created) VALUES(?, 7, ?, ?)",
                             [(1, "Uno", 1), (2, "Tre e", 2)])
        self.con.commit()
        app.sync_profiles(7, "x")
        self.assertEqual([tuple(r) for r in self.con.execute("SELECT name, cloud_pid FROM profiles ORDER BY id")],
                         [("Uno", 63), ("Tre e", 65)])
        self.assertEqual(self.riga("SELECT p_name, p_pin FROM users WHERE id=7"), ("Io", 1))


class Dischi(Libero):
    """I dischi: uno che dorme ci mette anche dieci secondi a rispondere."""

    def setUp(self):
        super().setUp()
        self.dischi = Path(tempfile.mkdtemp())
        self.metti("HOST_ROOT", self.dischi)
        self.finto("has_content", app.has_content)
        self.finto("folder_from_input", app.folder_from_input)

    def film(self, dove):
        f = self.dischi / dove
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"x")
        os.utime(f, (1, 1))
        return str(f)

    def test_cartelle_dell_account(self):
        """Le raccolte dell'account su questo PC: la cartella al suo posto, su un altro disco, che non c'e'."""
        self.film("e/Film/a.mkv")
        self.film("f/Serie/b.mkv")
        qui = {"id": 1, "name": "Vecchio nome", "folders": [str(self.dischi / "e/Film")], "owner": 7,
               "sync_id": "s1", "synced": True}
        self.raccolte(qui, {"id": 2, "name": "Tolta altrove", "folders": [], "owner": 7, "sync_id": "s9", "synced": True},
                      {"id": 3, "name": "Di un altro", "folders": [], "owner": 8, "sync_id": "s8", "synced": True})

        def voce(dove):
            return {"path": f"{self.dischi}/{dove}", "display": dove[0].upper() + ":\\" + dove[2:].replace("/", "\\")}
        account = [{"id": "s1", "name": "Film", "folders": [voce("e/Film")]},
                   {"id": "s2", "name": "Serie", "folders": [voce("g/Serie"), voce("e/Mai vista")]},
                   {"id": "s3", "name": "Ancora serie", "folders": [voce("g/Serie")]}]
        self.metti("user_setting", lambda uid, k: account)
        self.assertTrue(app.reconcile_libraries(7))
        libs = {r["name"]: r for r in app.config["libraries"]}
        self.assertEqual(set(libs), {"Film", "Serie", "Ancora serie", "Di un altro"})
        self.assertEqual(libs["Film"]["folders"], [str(self.dischi / "e/Film")])
        self.assertEqual(libs["Serie"]["folders"], [str(self.dischi / "f/Serie")])      # il disco ha cambiato lettera
        self.assertEqual([m["display"] for m in libs["Serie"]["missing"]], ["E:\\Mai vista"])
        self.assertEqual((libs["Ancora serie"]["folders"], len(libs["Ancora serie"]["missing"])), ([], 1))  # gia' presa
        self.assertFalse(app.reconcile_libraries(7))        # la seconda volta non cambia niente

    def test_disco_con_un_altra_lettera(self):
        self.film("f/Film/a.mkv")
        self.film("f/Altro/b.mkv")
        prima = str(self.dischi / "e/Film")
        self.con.execute("INSERT INTO items(id, kind, path) VALUES(1, 'movie', ?)", (prima + "/a.mkv",))
        self.con.execute("INSERT INTO items(id, kind, path) VALUES(2, 'movie', ?)", (str(self.dischi / "e/Altro/c.mkv"),))
        self.con.commit()
        self.raccolte({"id": 1, "name": "Film", "folders": [prima, str(self.dischi / "e/Altro")], "owner": 7})
        app.auto_relocate()
        dopo = str(self.dischi / "f/Film")
        # «Altro» sull'altro disco non ha gli stessi file: e' un'altra cartella che si chiama uguale
        self.assertEqual(app.config["libraries"][0]["folders"], [dopo, str(self.dischi / "e/Altro")])
        self.assertEqual(self.riga("SELECT path FROM items WHERE id=1"), (dopo + "/a.mkv",))

    def test_cartelle_scelte_a_mano(self):
        for nome in ("e/Film/a.mkv", "e/Serie/b.mkv", "f/Film/a.mkv"):
            self.film(nome)
        self.raccolte()
        self.metti("lib_changed", lambda: None)
        ctx = app.CURRENT.set(None)
        self.addCleanup(app.CURRENT.reset, ctx)
        app.libraries_create({"name": "Film", "folders": [str(self.dischi / "e/Film")]})
        n = app.config["libraries"][0]["id"]
        app.libraries_add_folders(n, {"path": str(self.dischi / "e/Serie")})
        app.libraries_relocate_folder(n, {"path": str(self.dischi / "e/Film"), "to": str(self.dischi / "f/Film")})
        self.assertEqual(sorted(app.config["libraries"][0]["folders"]),
                         [str(self.dischi / "e/Serie"), str(self.dischi / "f/Film")])

    def giro(self, walk):
        self.metti("probe", lambda path: dict(app.UNREADABLE, duration=60, vcodec="h264"))
        self.metti("tmdb_key", lambda: "")
        self.metti("queue_notice", lambda *a, **k: None)
        self.metti("walk_videos", walk)
        self.raccolte({"id": 1, "name": "Film", "folders": [str(self.dischi / "e/Film")], "owner": 7})
        app.scan()
        self.assertEqual(app.state["message"], "")

    def test_giro_delle_raccolte(self):
        """Un film nuovo all'inizio, e poi tante cartelle che il disco legge piano."""
        video = [Path(self.film(f"e/Film/{n} (2001).mkv")) for n in range(6)]

        def walk(root, *resto):
            for n, p in enumerate(video):
                time.sleep(.11)
                if n > 3:                # il primo film e' entrato da piu' di due decimi
                    self.guarda("walk_videos")
                yield video[0] if n else p
        self.giro(walk)
        self.assertEqual(self.riga("SELECT COUNT(*) FROM items"), (1,))

    def test_percorsi_cambiati_a_giro_finito(self):
        """Il disco cambia lettera proprio quando il giro sta per togliere i film che non ha trovato."""
        video = Path(self.film("e/Film/Uno (2001).mkv"))
        self.giro(lambda root, *resto: iter([video]))
        n = self.riga("SELECT id FROM items")[0]
        self.film("f/Film/Uno (2001).mkv")
        self.film("e/Film/altro.txt")
        vera, spostati = app.get_libraries, []

        def sposta():
            """La prima lettura dell'elenco, a giro finito, trova tutto come prima; subito dopo cambia."""
            out = vera()
            if spostati == [0]:
                spostati.append(1)
                con = app.db(raw=True)
                con.execute("UPDATE items SET path=?", (str(self.dischi / "f/Film/Uno (2001).mkv"),))
                con.commit()
                con.close()
                app.config["libraries"][0]["folders"] = [str(self.dischi / "f/Film")]
            return out

        def walk(root, *resto):
            spostati.append(0)
            yield from ()
        self.metti("walk_videos", walk)
        self.metti("get_libraries", sposta)
        app.scan()
        self.assertEqual(self.riga("SELECT id FROM items"), (n,))


class Accesso(unittest.TestCase):
    def test_chi_entra_non_aspetta(self):
        """A ogni richiesta si guarda chi e': succede sul filo che serve tutti, video compresi."""
        app.init_db()
        con = app.db(raw=True)
        self.addCleanup(con.close)
        con.execute("DELETE FROM user_sessions")
        con.execute("INSERT OR REPLACE INTO users(id, name, guest) VALUES(7, 'io', 1)")
        con.execute("INSERT INTO user_sessions(token, user_id, created, last_seen) VALUES(?, 7, 1, 1)",
                    (app.token_hash("gettone"),))
        con.commit()
        app.user_cache.clear()
        fermo = sqlite3.connect(app.DB_PATH)
        fermo.execute("BEGIN IMMEDIATE")            # un lavoro lungo sta scrivendo
        prima = time.monotonic()
        self.assertEqual(app.session_user("gettone")["id"], 7)
        self.assertLess(time.monotonic() - prima, 1)
        fermo.rollback()
        fermo.close()
        for _ in range(100):
            if con.execute("SELECT last_seen FROM user_sessions").fetchone()[0] > 1:
                break
            time.sleep(.05)
        self.assertGreater(con.execute("SELECT last_seen FROM user_sessions").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
