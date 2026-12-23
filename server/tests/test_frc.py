"""FRC Meter. Avvio (da server/): python -m unittest tests.test_frc"""
import os
import tempfile
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

F, M = {"gender": 1}, {"gender": 2}


class FrcIndex(unittest.TestCase):
    def test_musical_romantico_alto(self):
        v, parts = app.frc_index([10749, 10402, 35], ["musical", "love", "wedding", "singing"],
                                 [F, F, M, F, M, F], ["PG-13"])
        self.assertGreaterEqual(v, 75)
        self.assertEqual(parts["musical"], 10)
        self.assertEqual(parts["amore"], 10)

    def test_azione_violenta_basso(self):
        v, parts = app.frc_index([28, 53, 80], ["hitman", "revenge", "gun", "martial arts", "murder",
                                                "nudity", "buddy"], [M, M, M, M, F, M], ["R"])
        self.assertLessEqual(v, 8)
        self.assertLessEqual(parts["poca_azione"], 2)
        self.assertLessEqual(parts["niente_violenza"], 1)

    def test_western_tutto_maschile_basso(self):
        v, _ = app.frc_index([37], ["revenge", "gunfight"], [M, M, M, M, M, F], ["R"])
        self.assertLessEqual(v, 20)

    def test_guerra_basso(self):
        v, _ = app.frc_index([18, 53, 10752], ["world war ii", "nazi"], [M, M, F, M, M, M], ["R"])
        self.assertLessEqual(v, 15)

    def test_dramma_senza_amore_sotto_meta(self):
        v, _ = app.frc_index([18], [], [M, F, M, F], [])
        self.assertTrue(20 <= v <= 40, v)

    def test_capolavoro_scende(self):
        base = dict(genre_ids=[18, 10749], keywords=["love"], cast=[F, M, F, M])
        mediocre, _ = app.frc_index(**base, rating=6.0, votes=20000)
        top, parts = app.frc_index(**base, rating=8.6, votes=1500000)
        self.assertLess(top, mediocre)
        self.assertLess(parts["non_capolavoro"], 2)

    def test_valori_alzano(self):
        base = dict(genre_ids=[28, 12, 878], cast=[M, F, M, F], rating=7.9, votes=1500000)
        senza, _ = app.frc_index(keywords=["love affair", "marine"], **base)
        con, parts = app.frc_index(keywords=["love affair", "environmentalism", "culture clash",
                                             "indigenous", "racism"], **base)
        self.assertEqual(parts["valori"], 10)
        self.assertGreaterEqual(con, senza + 20)

    def test_animazione_alza(self):
        a, _ = app.frc_index([12, 35], [], [M, F], [])
        b, _ = app.frc_index([12, 35, 16], [], [M, F], [])
        self.assertEqual(b, a + 10)

    def test_cinecomic_moderni(self):
        args = ([28, 12, 878], ["superhero", "high school"], [M, F, M, M], ["PG-13"], False, 7.4, 750000)
        vecchio, _ = app.frc_index(*args, year=2002)
        nuovo, _ = app.frc_index(*args, year=2017)
        self.assertGreaterEqual(nuovo, 50)
        self.assertLess(vecchio, 25)

    def test_vietato_adulti(self):
        _, parts = app.frc_index([18], [], [], [], adult=True)
        self.assertEqual(parts["niente_erotismo"], 0)

    def test_parole_intere(self):
        # "glove" non e' "love", "gunther" non e' "gun"
        _, parts = app.frc_index([], ["glove", "gunther"], [], [])
        self.assertEqual(parts["amore"], 0)
        self.assertEqual(parts["niente_violenza"], 10)

    def test_da_scheda_tmdb(self):
        movie = {"genres": [{"id": 10749}], "keywords": {"keywords": [{"name": "first love"}]},
                 "credits": {"cast": [F, M]},
                 "release_dates": {"results": [{"iso_3166_1": "DE", "release_dates": [{"certification": "18"}]},
                                               {"iso_3166_1": "US", "release_dates": [{"certification": "NC-17"}]}]}}
        _, parts = app.frc_from_tmdb(movie, "movie")
        self.assertEqual(parts["niente_erotismo"], 6)
        show = {"genres": [{"id": 10759}], "keywords": {"results": [{"name": "gangster"}]},
                "content_ratings": {"results": [{"iso_3166_1": "US", "rating": "TV-MA"}]}}
        v, parts = app.frc_from_tmdb(show, "show")
        self.assertEqual(parts["niente_erotismo"], 9)
        self.assertLess(v, 40)


if __name__ == "__main__":
    unittest.main()
