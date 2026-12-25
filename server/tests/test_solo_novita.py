"""Avvisi «titoli nuovi» solo per cose davvero nuove: un titolo che il catalogo aveva
gia' avuto (disco sostituito, file riletti) non si annuncia di nuovo.
Avvio (da server/): python -m unittest tests.test_solo_novita"""
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def setUpModule():
    app.init_db()


class SoloNovita(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp()) / "Video"
        self.root.mkdir()
        self.libs = [{"id": 1, "name": "Video", "folders": [str(self.root)], "owner": 7}]
        con = app.db(raw=True)
        for t in ("items", "shows", "seen_titles", "notice_wait"):
            con.execute(f"DELETE FROM {t}")
        con.commit()
        con.close()
        self.sent = []

    def video(self, name):
        p = self.root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")
        t = time.time() - 3600
        os.utime(p, (t, t))
        return p

    def scan(self, flush=True):
        with mock.patch.object(app, "get_libraries", return_value=self.libs), \
                mock.patch.dict(app.config, {"libraries": self.libs}), \
                mock.patch.object(app, "probe", return_value={"duration": 1, "vcodec": "h264", "acodec": "", "pix": "",
                                                              "width": 0, "height": 0, "fps": 0}), \
                mock.patch.object(app, "tmdb_key", return_value=""), \
                mock.patch.object(app, "friends_shared", return_value=False), \
                mock.patch.object(app, "queue_notice", side_effect=lambda uid, b: self.sent.append(b)):
            app.scan()
            if flush:
                app.flush_new_titles(force=True)

    def text(self):
        return " ".join(b["title"] + " " + b["body"] for b in self.sent)

    def test_serie_riletta_non_avvisa(self):
        self.video("Film Vecchio (2001).mkv")
        self.video("Lost/Season 1/Lost S01E01.mkv")
        self.video("Lost/Season 1/Lost S01E02.mkv")
        self.scan()
        # Disco sostituito: i file spariscono dal catalogo e poi tornano
        for p in list(self.root.rglob("*.mkv")):
            p.unlink()
        self.video("segnaposto.txt")   # cartella non vuota: i titoli spariti si tolgono
        self.scan()
        con = app.db(raw=True)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM items").fetchone()[0], 0)
        con.close()
        self.sent.clear()
        self.video("Film Vecchio (2001).mkv")
        self.video("Lost/Season 1/Lost S01E01.mkv")
        self.video("Lost/Season 1/Lost S01E02.mkv")
        self.scan()
        self.assertEqual(self.sent, [])

    def test_episodio_nuovo_avvisa_ancora(self):
        self.video("Lost/Season 1/Lost S01E01.mkv")
        self.scan()
        self.sent.clear()
        self.video("Lost/Season 1/Lost S01E01 copia.mkv")   # stesso episodio, file diverso
        self.video("Lost/Season 1/Lost S01E03.mkv")
        self.video("Film Nuovo (2024).mkv")
        self.scan()
        txt = self.text()
        self.assertIn("Film Nuovo", txt)
        self.assertIn("nuovo episodio", txt)
        self.assertNotIn("2 nuovi episodi", txt)
        # Toccandoli si apre la scheda giusta, su questo server
        con = app.db(raw=True)
        film = con.execute("SELECT id FROM items WHERE kind='movie' AND title LIKE 'Film Nuovo%'").fetchone()["id"]
        show = con.execute("SELECT id FROM shows").fetchone()["id"]
        con.close()
        links = {b["title"]: b.get("link") for b in self.sent}
        self.assertRegex(links["Nuovo film"], rf"^@[0-9a-f]{{8}}/#/item/{film}$")
        eps = [v for k, v in links.items() if "episodio" in k]
        self.assertEqual(len(eps), 1)
        self.assertRegex(eps[0], rf"^@[0-9a-f]{{8}}/#/show/{show}\?season=1$")

    def test_episodi_a_rate_un_avviso_solo(self):
        # Una stagione copiata un po' alla volta: ogni lettura ne trova uno o due,
        # ma l'avviso parte uno solo, quando smettono di arrivare
        self.video("Film Vecchio (2001).mkv")
        self.scan()
        self.sent.clear()
        for e in (1, 2, 3, 5):
            self.video(f"Lost/Season 1/Lost S01E0{e}.mkv")
            self.scan(flush=False)
            with mock.patch.object(app, "queue_notice", side_effect=lambda uid, b: self.sent.append(b)):
                app.flush_new_titles()          # arrivano ancora file: si aspetta
        self.assertEqual(self.sent, [])
        self.scan()                             # niente di nuovo, ma intanto e' passato il tempo
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["title"], "Lost: 4 nuovi episodi")
        self.assertIn("episodi 1–3, 5", self.sent[0]["body"])
        self.sent.clear()
        self.scan()
        self.assertEqual(self.sent, [])

    def test_attesa_massima(self):
        con = app.db(raw=True)
        old = time.time() - app.NOTICE_WAIT_MAX - 1
        con.execute("INSERT INTO notice_wait(item_id, user_id, t) VALUES(999999, 7, ?)", (old,))
        con.execute("INSERT INTO notice_wait(item_id, user_id, t) VALUES(999998, 7, ?)", (time.time(),))
        con.commit()
        con.close()
        app.flush_new_titles()                  # file spariti: nessun avviso, ma la coda si svuota
        con = app.db(raw=True)
        self.assertEqual(con.execute("SELECT COUNT(*) FROM notice_wait").fetchone()[0], 0)
        con.close()

    def test_scheda_gia_vista_con_altro_nome(self):
        con = app.db(raw=True)
        rows = [{"kind": "movie", "path": "/x/Dune.mkv", "season": None, "episode": None, "tmdb_id": 438631,
                 "show_tmdb": None, "show_key": None}]
        con.executemany("INSERT OR IGNORE INTO seen_titles(k, t) VALUES(?, 0)",
                        [(k,) for r in rows for k in app.title_keys(r)])
        con.commit()
        new = dict(rows[0], id=1, path="/y/Dune Parte Uno 4K.mkv")
        other = dict(rows[0], id=2, path="/y/Altro.mkv", tmdb_id=1)
        self.assertEqual(app.already_seen(con, [new, other]), {1})
        con.close()

    def test_riavvio_a_meta(self):
        """Il server si spegne prima di aver preparato gli avvisi: li prepara la lettura dopo."""
        self.video("Film Vecchio (2001).mkv")
        self.scan()
        self.video("Film Nuovo (2020).mkv")
        with mock.patch.object(app, "ask_tmdb", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.scan()
        self.assertEqual(self.sent, [])
        self.scan()
        self.assertIn("Film Nuovo", self.text())
        self.assertNotIn("Film Vecchio", self.text())
        self.sent.clear()
        self.scan()                                 # e una volta sola
        self.assertEqual(self.sent, [])

    def test_riavvio_mentre_nasce_la_raccolta(self):
        """Meta' dei titoli di una raccolta nuova era gia' entrata: l'altra meta' non e' una novita'."""
        self.video("Film A (2001).mkv")
        with mock.patch.object(app, "ask_tmdb", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.scan()
        self.video("Film B (2002).mkv")
        self.scan()
        self.assertEqual(self.sent, [])

    def test_spostato_con_un_riavvio_in_mezzo(self):
        """Un episodio senza numero cambia cartella: lo riconosce il nome del file, anche se il server si spegne."""
        self.video("Film Vecchio (2001).mkv")
        p = self.video("Lost/Dietro le quinte.mkv")
        self.scan()
        self.sent.clear()
        p.unlink()
        self.video("Lost/Extra/Dietro le quinte.mkv")
        with mock.patch.object(app, "ask_tmdb", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.scan()
        self.scan()
        self.assertEqual(self.sent, [])


if __name__ == "__main__":
    unittest.main()
