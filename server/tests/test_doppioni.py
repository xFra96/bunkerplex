"""I doppioni: quale copia si puo' togliere, e quale deve restare al suo posto.
Avvio (da server/): python -m unittest tests.test_doppioni"""
import asyncio
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from fastapi import HTTPException  # noqa: E402
from tests.tutto import app  # noqa: E402

BUONA, ROVINATA, INTERA = 1, 2, 3


class Doppioni(unittest.TestCase):
    def setUp(self):
        app.init_db()
        self.disco = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.disco, True)
        self.film = self.disco / "g" / "Film"
        self.film.mkdir(parents=True)
        con = app.db(raw=True)
        for t in ("items", "shows", "user_items"):
            con.execute(f"DELETE FROM {t}")
        for i, codec, width in ((BUONA, "h264", 1280), (ROVINATA, "", None)):
            (self.film / f"{i}.mkv").write_bytes(b"x" * 100 * i)
            con.execute("INSERT INTO items(id, kind, path, title, year, tmdb_id, library_id, vcodec, width, size) "
                        "VALUES(?, 'movie', ?, 'Il film', 1984, 311, 1, ?, ?, ?)",
                        (i, str(self.film / f"{i}.mkv"), codec, width, 100 * i))
        con.commit()
        con.close()
        for nome, valore in (("HOST_ROOT", self.disco), ("manager_only", lambda: None), ("scan_async", lambda: None),
                             ("TRASH_REQUEST", self.disco / "richiesta.json"), ("TRASH_RESULT", self.disco / "esito.json")):
            p = mock.patch.object(app, nome, valore)
            p.start()
            self.addCleanup(p.stop)
        for p in (mock.patch.object(app.updater, "agent", return_value={"at": time.time()}),
                  mock.patch.dict(app.config, {"dup_ignore": [], "libraries": [{"id": 1, "name": "Film", "folders": [str(self.film)]}]}),
                  mock.patch.dict(app._offline, {"at": 0.0, "roots": []})):
            p.start()
            self.addCleanup(p.stop)

    def copie(self):
        """Le copie della pagina «Doppioni»: numero -> (rovinata, da tenere)."""
        groups = asyncio.run(app.duplicates_list())["groups"]
        return {x["id"]: (x["broken"], x["keep"]) for g in groups for x in g["items"]}

    def butta(self, item):
        """La richiesta di togliere una copia, con l'aiutante sul PC che risponde. None se e' andata, senno' il motivo."""
        def aiutante():
            while not fine.is_set():
                try:
                    req = json.loads(app.TRASH_REQUEST.read_text())
                except (OSError, ValueError):
                    time.sleep(0.02)
                    continue
                app.TRASH_REQUEST.unlink()
                for f in req["files"]:
                    (self.film / f.rsplit("\\", 1)[1]).unlink()
                app.TRASH_RESULT.write_text(json.dumps({"id": req["id"], "ok": True, "message": ""}))

        async def leggi(_):
            return {"id": item}
        fine = threading.Event()
        t = threading.Thread(target=aiutante)
        t.start()
        try:
            with mock.patch.object(app, "read_json", leggi):
                asyncio.run(app.duplicates_trash(None))
            return None
        except HTTPException as ex:
            return ex.status_code, ex.detail
        finally:
            fine.set()
            t.join()

    def test_la_copia_buona_non_si_butta_se_l_altra_e_rovinata(self):
        self.assertEqual(self.copie(), {BUONA: (False, True), ROVINATA: (True, False)})
        stato, motivo = self.butta(BUONA)
        self.assertEqual(stato, 409)
        self.assertIn("rovinat", motivo)
        self.assertTrue((self.film / "1.mkv").is_file())
        self.assertIsNone(self.butta(ROVINATA))
        self.assertFalse((self.film / "2.mkv").exists())
        self.assertEqual(self.copie(), {})             # quella tolta sparisce subito, senza aspettare la rilettura
        self.assertIsNone(self.butta(ROVINATA))        # premuto di nuovo (la risposta si era persa): e' gia' fatto
        con = app.db(raw=True)
        con.execute("DELETE FROM items WHERE id=?", (ROVINATA,))
        con.commit()
        con.close()
        self.assertIsNone(self.butta(ROVINATA))        # anche a raccolte rilette
        self.assertEqual(self.butta(BUONA)[0], 404)    # quella rimasta non e' piu' un doppione
        self.assertTrue((self.film / "1.mkv").is_file())

    def test_tra_due_copie_buone_si_sceglie(self):
        con = app.db(raw=True)
        con.execute("UPDATE items SET vcodec='hevc', width=1920 WHERE id=?", (ROVINATA,))
        con.commit()
        con.close()
        self.assertEqual(self.copie(), {BUONA: (False, False), ROVINATA: (False, False)})
        self.assertIsNone(self.butta(BUONA))

    def test_con_l_altra_copia_su_un_disco_scollegato(self):
        altro = self.disco / "h" / "Film"
        con = app.db(raw=True)
        con.execute("INSERT INTO items(id, kind, path, title, year, tmdb_id, library_id, vcodec, width, size) "
                    "VALUES(?, 'movie', ?, 'Il film', 1984, 311, 1, 'hevc', 1920, 900)", (INTERA, str(altro / "3.mkv")))
        con.execute("DELETE FROM items WHERE id=?", (BUONA,))
        con.commit()
        con.close()
        app.config["libraries"][0]["folders"].append(str(altro))
        self.assertEqual(self.copie(), {ROVINATA: (True, False), INTERA: (False, False)})
        self.assertEqual(self.butta(ROVINATA)[0], 409)          # l'altra non si vede: non si tocca niente
        altro.mkdir(parents=True)
        (altro / "3.mkv").write_bytes(b"x" * 900)
        app._offline["at"] = 0.0
        self.assertEqual(self.copie(), {ROVINATA: (True, False), INTERA: (False, True)})
        self.assertIsNone(self.butta(ROVINATA))


if __name__ == "__main__":
    unittest.main()
