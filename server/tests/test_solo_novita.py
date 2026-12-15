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
import app  # noqa: E402


def setUpModule():
    app.init_db()


class SoloNovita(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp()) / "Video"
        self.root.mkdir()
        self.libs = [{"id": 1, "name": "Video", "folders": [str(self.root)], "owner": 7}]
        con = app.db(raw=True)
        for t in ("items", "shows", "seen_titles"):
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

    def scan(self):
        with mock.patch.object(app, "get_libraries", return_value=self.libs), \
                mock.patch.dict(app.config, {"libraries": self.libs}), \
                mock.patch.object(app, "probe", return_value={"duration": 1, "vcodec": "", "acodec": "", "pix": "",
                                                              "width": 0, "height": 0, "fps": 0}), \
                mock.patch.object(app, "tmdb_key", return_value=""), \
                mock.patch.object(app, "friends_shared", return_value=False), \
                mock.patch.object(app, "queue_notice", side_effect=lambda uid, b: self.sent.append(b)):
            app.scan()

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


if __name__ == "__main__":
    unittest.main()
