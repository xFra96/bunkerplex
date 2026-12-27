"""Voti IMDb e locandine. Avvio (da server/): python -m unittest tests.test_schede"""
import gzip
import io
import os
import tempfile
import threading
import unittest
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class Locandina(unittest.TestCase):
    def test_principale_di_una_stagione_scartata(self):
        m = {"poster_path": "/stagione4.jpg", "images": {"posters": [
            {"file_path": "/stagione4.jpg", "iso_639_1": "it", "vote_count": 0, "vote_average": 0},
            {"file_path": "/serie.jpg", "iso_639_1": "en", "vote_count": 32, "vote_average": 7.0},
            {"file_path": "/altra.jpg", "iso_639_1": "en", "vote_count": 3, "vote_average": 7.5}]}}
        self.assertEqual(app.show_poster(m), "/altra.jpg")

    def test_italiana_votata_vince(self):
        m = {"poster_path": "/a.jpg", "images": {"posters": [
            {"file_path": "/a.jpg", "iso_639_1": "it", "vote_count": 0},
            {"file_path": "/it.jpg", "iso_639_1": "it", "vote_count": 2, "vote_average": 5.3},
            {"file_path": "/en.jpg", "iso_639_1": "en", "vote_count": 40, "vote_average": 6}]}}
        self.assertEqual(app.show_poster(m), "/it.jpg")

    def test_principale_votata_resta(self):
        m = {"poster_path": "/en.jpg", "images": {"posters": [
            {"file_path": "/en.jpg", "iso_639_1": "en", "vote_count": 5, "vote_average": 5},
            {"file_path": "/x.jpg", "iso_639_1": "en", "vote_count": 9, "vote_average": 6}]}}
        self.assertEqual(app.show_poster(m), "/en.jpg")
        self.assertEqual(app.show_poster({"poster_path": "/p.jpg"}), "/p.jpg")


def rete(fallita=None):
    """La rete verso le immagini di TMDB: risponde, o fallisce con questo errore."""
    return mock.patch.object(app.urllib.request, "urlopen",
                             side_effect=fallita or (lambda req, **k: io.BytesIO(req.full_url.encode())))


class Immagini(unittest.TestCase):
    """Un'immagine che c'e' non si scarica piu'. Una che manca si scarica quando serve, senza aspettare la prossima
    scheda: di un film vecchio arriva dopo sei mesi."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.img = Path(tmp.name)
        for p in (mock.patch.object(app, "IMG", self.img),
                  mock.patch.dict(app.picture_state, missing=set(), down_until=0.0)):
            p.start()
            self.addCleanup(p.stop)

    def chiesta(self, name, size=0):
        try:
            return Path(app.image(name, size).path).read_bytes().decode()
        except app.HTTPException as ex:
            return ex.status_code

    def test_disco_pieno(self):
        """Salvata a meta' resterebbe rotta per sempre."""
        with rete(), mock.patch("os.fsync", side_effect=OSError("disco pieno")):
            self.assertEqual(app.fetch_image("/a.jpg", "w500"), "w500_a.jpg")
        self.assertFalse((self.img / "w500_a.jpg").exists())
        app.picture_state["down_until"] = 0          # un minuto dopo
        with rete():
            self.assertEqual(self.chiesta("w500_a.jpg"), "https://image.tmdb.org/t/p/w500/a.jpg")

    def test_rete_caduta_proprio_allora(self):
        with rete(urllib.error.URLError("giu'")) as chiesto:
            self.assertEqual(app.fetch_image("/a.jpg", "w500"), "w500_a.jpg")
            self.assertEqual(self.chiesta("w500_a.jpg"), 404)
            self.assertEqual(chiesto.call_count, 1)          # per un minuto non si insiste
        app.picture_state["down_until"] = 0
        with rete():
            self.assertEqual(self.chiesta("w500_a.jpg"), "https://image.tmdb.org/t/p/w500/a.jpg")

    def test_catalogo_di_un_altro_pc(self):
        """Ripristinato dal backup: i nomi ci sono, la cartella delle immagini e' vuota."""
        with rete():
            self.assertEqual(self.chiesta("w500_a.jpg", 342), "https://image.tmdb.org/t/p/w342/a.jpg")
            self.assertEqual(self.chiesta("w1280_b.jpg"), "https://image.tmdb.org/t/p/w1280/b.jpg")
            self.assertEqual(self.chiesta("w185_c.jpg", 342), "https://image.tmdb.org/t/p/w185/c.jpg")    # e' gia' piccola
        with rete(AssertionError("sul disco c'e' gia'")):
            self.assertEqual(self.chiesta("w500_a.jpg", 342), "https://image.tmdb.org/t/p/w342/a.jpg")

    def test_tmdb_non_ce_l_ha(self):
        with rete(urllib.error.HTTPError("", 404, "", {}, None)) as chiesto:
            for _ in range(2):
                self.assertEqual(self.chiesta("w500_a.jpg"), 404)
            self.assertEqual(chiesto.call_count, 1)          # non si richiede piu'
        with rete():                                         # le altre si'
            self.assertEqual(self.chiesta("w500_b.jpg"), "https://image.tmdb.org/t/p/w500/b.jpg")

    def test_solo_immagini_di_tmdb(self):
        with rete(AssertionError("non si chiede niente")):
            for name in ("local_m3.jpg", "thumb_3.jpg", "w500_", "../config.json", "w500_a.jpg?x"):
                self.assertEqual(self.chiesta(name), 404, name)

    def test_la_stessa_a_piu_dispositivi(self):
        """La chiedono in quattro nello stesso momento: ce l'hanno tutti, e le versioni leggere non si spengono."""
        together = threading.Barrier(4)

        class Risposta(io.BytesIO):
            def read(self, *a):
                together.wait(5)
                return super().read(*a)
        with mock.patch.object(app.urllib.request, "urlopen", side_effect=lambda *a, **k: Risposta(b"x" * 90000)), \
                ThreadPoolExecutor(4) as pool:
            for n in range(25):
                got = list(pool.map(lambda _: app.small_image(f"w500_{n}.jpg", 342), range(4)))
                self.assertEqual(got, [self.img / f"w342_{n}.jpg"] * 4)
        self.assertEqual(app.picture_state["down_until"], 0)


class TmdbInciampa(unittest.TestCase):
    """Un errore passeggero di TMDB non vuol dire che il titolo non c'e': quello che manca resta in coda."""
    def setUp(self):
        app.init_db()
        self.con = app.db(raw=True)
        self.addCleanup(self.con.close)
        for t in ("items", "shows", "collections"):
            self.con.execute(f"DELETE FROM {t}")
        self.con.execute("INSERT INTO shows(id, folder, title, tmdb_id, meta_done) VALUES(7, 'show:s', 'Serie', 70, 1)")
        self.con.execute("INSERT INTO items(id, kind, path, show_id, season, episode, meta_done) VALUES(1, 'episode', '/x/1.mkv', 7, 1, 1, 0)")
        self.con.execute("INSERT INTO items(id, kind, path, title, meta_done) VALUES(2, 'movie', '/x/f.mkv', 'Film', 0)")
        self.con.commit()

    def tmdb(self, code, dove):
        """TMDB risponde a tutto, tranne che a questa domanda."""
        def finta(path, _key=None, language="it-IT", **k):
            if dove in path + "?" + language:
                raise urllib.error.HTTPError(path, code, "", {}, None)
            return {"id": 20, "title": "Film", "name": "Saga", "overview": "" if language == "it-IT" else "Plot",
                    "belongs_to_collection": {"id": 9, "name": "Saga"}, "parts": [{"id": 20, "title": "Film"}],
                    "seasons": [{"season_number": 1, "episode_count": 9}]}
        return mock.patch.object(app, "tmdb", finta)

    def test_puntata_nuova(self):
        serie = self.con.execute("SELECT * FROM shows").fetchone()
        for dove in ("/season/1", "/tv/70?"):
            with self.tmdb(503, dove), self.assertRaises(urllib.error.HTTPError):
                app.enrich_episodes(self.con, serie)
            self.assertEqual(self.con.execute("SELECT meta_done FROM items WHERE id=1").fetchone()[0], 0)
        with self.tmdb(404, "/season/1"):                # questa non c'e' davvero: ci si riprova fra un giorno
            app.enrich_episodes(self.con, serie)
        self.assertEqual(tuple(self.con.execute("SELECT meta_done, meta_tries FROM items WHERE id=1").fetchone()), (1, 1))

    def test_trama_in_inglese(self):
        with self.tmdb(503, "/movie/20?en-US"), self.assertRaises(urllib.error.HTTPError):
            app.apply_movie(self.con, 2, 20)
        self.assertEqual(self.con.execute("SELECT meta_done FROM items WHERE id=2").fetchone()[0], 0)
        with self.tmdb(503, "niente"):
            app.apply_movie(self.con, 2, 20)
        self.assertEqual(self.con.execute("SELECT overview FROM items WHERE id=2").fetchone()[0], "Plot")

    def test_saga_da_rileggere(self):
        """Ogni mese si rilegge: se TMDB non va, trama ed elenco dei film restano quelli di prima."""
        self.con.execute("INSERT INTO collections(id, name, overview, parts, updated) VALUES(9, 'Saga', 'Trama', '[1]', 1)")
        with self.tmdb(503, "/collection/"), self.assertRaises(urllib.error.HTTPError):
            app.set_collection(self.con, 2, {"belongs_to_collection": {"id": 9, "name": "Saga"}})
        self.assertEqual(tuple(self.con.execute("SELECT overview, parts FROM collections").fetchone()), ("Trama", "[1]"))


class VotiImdb(unittest.TestCase):
    def test_voti_dal_file_giornaliero(self):
        app.init_db()
        con = app.db(raw=True)
        con.execute("DELETE FROM items")
        con.execute("INSERT INTO items(id, kind, path, title, imdb_id) VALUES(901, 'movie', '/x/a.mkv', 'A', 'tt0111161')")
        con.execute("INSERT INTO items(id, kind, path, title, imdb_id) VALUES(902, 'movie', '/x/b.mkv', 'B', 'tt9999999')")
        con.commit()
        con.close()
        data = gzip.compress(b"tconst\taverageRating\tnumVotes\ntt0000001\t5.7\t2100\ntt0111161\t9.3\t3000000\n")
        with mock.patch.object(app.urllib.request, "urlopen", return_value=io.BytesIO(data)), \
                mock.patch.object(app, "save_config"):
            app.config.pop("imdb_ratings_at", None)
            app.imdb_ratings()
        con = app.db(raw=True)
        rows = {r["id"]: (r["imdb_rating"], r["imdb_votes"])
                for r in con.execute("SELECT id, imdb_rating, imdb_votes FROM items")}
        con.close()
        self.assertEqual(rows[901], (9.3, 3000000))
        self.assertEqual(rows[902], (0, 0))


if __name__ == "__main__":
    unittest.main()
