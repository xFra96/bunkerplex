"""Trailer dei titoli: quale si sceglie, come si riempiono i titoli gia' in catalogo (vedi trailer_of
ed extras_fill). Avvio (da server/): python -m unittest tests.test_trailer"""
import os
import tempfile
import unittest
import urllib.error
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def video(key, lang="en", kind="Trailer", official=True, at="2020-01-01", site="YouTube"):
    return {"key": key, "iso_639_1": lang, "type": kind, "official": official, "published_at": at, "site": site}


class Scelta(unittest.TestCase):
    def test_quale(self):
        for perche, videos, atteso in (
                ("nessun video", [], ""),
                ("italiano prima di inglese, anche se teaser", [video("en"), video("it", "it", "Teaser")], "it"),
                ("trailer prima di teaser", [video("tea", kind="Teaser", at="2019"), video("tra")], "tra"),
                ("ufficiale prima degli altri", [video("fan", official=False, at="2018"), video("uff")], "uff"),
                ("il primo uscito", [video("s4", at="2023-05-01"), video("s1", at="2016-06-01")], "s1"),
                ("solo YouTube, solo trailer", [video("vim", site="Vimeo"), video("dietro", kind="Featurette")], "")):
            with self.subTest(perche):
                self.assertEqual(app.trailer_of({"videos": {"results": videos}}), atteso)
        self.assertEqual(app.trailer_of({}), "")


class Riempimento(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows"):
            con.execute(f"DELETE FROM {t}")
        con.executemany("INSERT INTO items(id, kind, path, title, tmdb_id, frc, trailer, library_id) VALUES(?,?,?,?,?,?,?,1)", [
            (1, "movie", "/a/1.mkv", "Da chiedere", 11, 40, None),
            (2, "movie", "/a/2.mkv", "Gia' chiesto", 12, 40, ""),
            (3, "movie", "/a/3.mkv", "Sparito da TMDB", 13, 40, None),
            (4, "movie", "/a/4.mkv", "Senza scheda", None, None, None)])
        con.execute("INSERT INTO shows(id, folder, title, tmdb_id, library_id) VALUES(5, 's', 'Serie nuova', 21, 1)")
        con.commit()
        con.close()

    def test_una_volta_sola_per_titolo(self):
        chiesti = []

        def tmdb(path, **k):
            chiesti.append(path)
            self.assertIn("videos", k["append_to_response"])
            if path.endswith("/13"):
                raise urllib.error.HTTPError(path, 404, "", {}, None)
            return {"id": 1, "videos": {"results": [video("T" + path[-2:], "it")]}}
        with mock.patch.object(app, "tmdb", tmdb), mock.patch.object(app.time, "sleep"), \
                mock.patch.dict(app.config, frc_version=app.FRC_VERSION):
            app.extras_fill()
            self.assertEqual(sorted(chiesti), ["/movie/11", "/movie/13", "/tv/21"])
            app.extras_fill()
            self.assertEqual(len(chiesti), 3, "un titolo gia' chiesto non si richiede")
        self.assertEqual(app.item_detail(1)["trailer"], "T11")
        self.assertEqual(app.item_detail(3)["trailer"], "")
        self.assertEqual(app.show_detail(5)["trailer"], "T21")


if __name__ == "__main__":
    unittest.main()
