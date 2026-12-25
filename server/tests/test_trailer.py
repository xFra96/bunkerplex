"""Trailer dei titoli e scene nei titoli di coda dei film: come si leggono da TMDB, come si riempiono i
titoli gia' in catalogo (vedi trailer_of, stinger_of ed extras_fill).
Avvio (da server/): python -m unittest tests.test_trailer"""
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

    def test_scene_nei_titoli(self):
        for perche, ids, atteso in (("nessuna", [], 0), ("altre parole", [9715], 0), ("durante", [9715, 179431], 1),
                                    ("dopo", [179430], 2), ("dopo, detta in due modi", [179430, 387150], 2),
                                    ("tutte e due", [179430, 179431], 3)):
            with self.subTest(perche):
                self.assertEqual(app.stinger_of({"keywords": {"keywords": [{"id": i, "name": "x"} for i in ids]}}), atteso)
        self.assertEqual(app.stinger_of({}), 0)


class Riempimento(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows"):
            con.execute(f"DELETE FROM {t}")
        con.executemany("INSERT INTO items(id, kind, path, title, tmdb_id, frc, trailer, stinger, library_id) "
                        "VALUES(?,?,?,?,?,?,?,?,1)", [
            (1, "movie", "/a/1.mkv", "Da chiedere", 11, 40, None, None),
            (2, "movie", "/a/2.mkv", "Gia' chiesto", 12, 40, "", 0),
            (3, "movie", "/a/3.mkv", "Sparito da TMDB", 13, 40, None, None),
            (4, "movie", "/a/4.mkv", "Senza scheda", None, None, None, None),
            (6, "movie", "/a/6.mkv", "Chiesto prima che si guardassero le scene", 16, 40, "", None)])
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
            return {"id": 1, "videos": {"results": [video("T" + path[-2:], "it")]},
                    "keywords": {"keywords": [{"id": 179430, "name": "aftercreditsstinger"}]}}
        with mock.patch.object(app, "tmdb", tmdb), mock.patch.object(app.time, "sleep"), \
                mock.patch.dict(app.config, frc_version=app.FRC_VERSION):
            app.extras_fill()
            self.assertEqual(sorted(chiesti), ["/movie/11", "/movie/13", "/movie/16", "/tv/21"])
            app.extras_fill()
            self.assertEqual(len(chiesti), 4, "un titolo gia' chiesto non si richiede")
        for item, trailer, scene in ((1, "T11", 2), (2, "", 0), (3, "", 0), (6, "T16", 2)):
            with self.subTest(item):
                d = app.item_detail(item)
                self.assertEqual((d["trailer"], d["stinger"]), (trailer, scene))
        self.assertEqual(app.show_detail(5)["trailer"], "T21")


if __name__ == "__main__":
    unittest.main()
