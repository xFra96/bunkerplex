"""Titoli di coda riconosciuti dall'immagine.
Avvio (da server/): python -m unittest tests.test_titoli_coda"""
import random
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sigle

W, H = sigle.CRED_W, sigle.CRED_H


def picture(paint):
    """Un fotogramma: paint(x, y) e' il grigio di ogni punto."""
    return bytes(min(255, max(0, int(paint(x, y)))) for y in range(H) for x in range(W))


def letters(x, y):
    """Quattro righe di scritte al centro: tratti di un punto o due."""
    return 40 <= y < 70 and y % 8 < 5 and 50 <= x < 140 and x * 7 % 5 < 2


class TitoliDiCoda(unittest.TestCase):
    def kind(self, paint):
        return sigle.frame_kind(picture(paint))

    def test_titoli_e_nero(self):
        self.assertEqual(self.kind(lambda x, y: 16), "b")
        self.assertEqual(self.kind(lambda x, y: 220 if letters(x, y) else 16), "c")

    def test_scene(self):
        self.assertEqual(self.kind(lambda x, y: (x * 7 + y * 3) % 256), "n")
        # Le bande nere dei film larghi non contano
        self.assertEqual(self.kind(lambda x, y: 16 if min(y, H - y) < 14 else (x * 7 + y * 3) % 256), "n")
        # Scritte su un'immagine chiara
        self.assertEqual(self.kind(lambda x, y: 220 if letters(x, y) else 90), "n")

    def test_scena_buia(self):
        """Non e' nero uguale dappertutto, o ha luci larghe: una stanza, una finestra, la luna."""
        rng = random.Random(4)
        self.assertEqual(self.kind(lambda x, y: 220 if letters(x, y) else 16 + x / 6 + rng.random() * 8), "n")
        self.assertEqual(self.kind(lambda x, y: 180 if 60 <= x < 100 and 30 <= y < 60 else 16), "n")
        self.assertEqual(self.kind(lambda x, y: 230 if (x - 90) ** 2 + (y - 50) ** 2 < 100 else 16), "n")
        lamps = {(rng.randrange(W), rng.randrange(H)) for _ in range(900)}      # una citta' di notte, fino al bordo
        self.assertEqual(self.kind(lambda x, y: 200 if (x, y) in lamps else 16), "n")

    def test_video_in_4_3(self):
        """Ha gia' due bande nere ai lati: dentro, le luci di una scena arrivano fino alla banda."""
        def bands(paint):
            return lambda x, y: paint(x, y) if 24 <= x < 168 else 16
        self.assertEqual(self.kind(bands(lambda x, y: 200 if x % 7 < 4 and y % 9 < 5 else 16 + x % 30)), "n")
        self.assertEqual(self.kind(bands(lambda x, y: 220 if letters(x, y) else 16)), "c")

    def test_scritte_fitte(self):
        """Tre colonne di nomi piccoli, quasi da un lato all'altro."""
        self.assertEqual(self.kind(lambda x, y: 200 if 22 <= x < 170 and x * 7 % 5 < 2 and y % 4 < 2 else 16), "c")

    def test_dove_partono(self):
        for kinds, at in (("n" * 20 + "b" + "c" * 20, 21),
                          ("n" * 9 + "c" * 20 + "n" * 10, 9),              # poi una scenetta
                          ("n" * 9 + "c" * 8 + "n" * 20, None),            # poi soprattutto video: non si taglia
                          ("n" * 9 + "c" * 8 + "n" * 20 + "c" * 8, 37),
                          ("n" * 9 + "cccccc" + "n" * 6 + "c" * 30, 21),   # una scena buia poco prima
                          ("n" * 9 + "ccc" + "nnn" + "c" * 30, 9),         # un disegno tra i titoli
                          ("n" * 40 + "cc" + "bbb", None), ("", None)):
            self.assertEqual(sigle.credits_in(kinds), at, kinds)
        # Finita una puntata parte la successiva: una scena vera dopo i titoli non va persa
        for scene, at in ((19, 9), (20, None)):
            kinds = "n" * 9 + "c" * 40 + "n" * scene
            self.assertEqual((sigle.credits_in(kinds), sigle.credits_in(kinds, episode=True)), (9, at))

    def test_si_guarda_dal_fondo(self):
        """Un pezzo per volta, e ci si ferma al primo senza titoli."""
        film = "n" * 3100 + "c" * 400 + "n" * 100              # due ore: i titoli partono a 6200 s
        asked = []

        def kinds(path, start, length, keys):
            asked.append((round(start), keys))
            return film[round(start / 2):round((start + length) / 2)]
        with mock.patch.object(sigle, "frame_kinds", kinds):
            self.assertEqual(sigle.movie_credits("x", 7200), 6200)
            self.assertEqual(asked, [(t, True) for t in range(7110, 6029, -90)])
            asked.clear()
            film = "n" * 1470 + "c" * 20 + "n" * 10            # una puntata di 50 minuti, mezzo minuto di titoli
            self.assertEqual(sigle.episode_credits("x", 3000, None), 2940)
            self.assertEqual(asked, [(2910, False), (2820, True)])
            self.assertIsNone(sigle.movie_credits("x", 7200, stop=lambda: True))
            asked.clear()
            film = "n" * 3000 + "c" * 500                      # le immagini finiscono 200 s prima dell'audio
            self.assertEqual(sigle.movie_credits("x", 7200), 6000)
            self.assertEqual([t for t, _ in asked[:3]], [7110, 7020, 6930])
        with mock.patch.object(sigle, "frame_kinds", return_value="") as letti:      # non si legge
            self.assertIsNone(sigle.movie_credits("x", 7200))
            self.assertEqual(letti.call_count, 3)

    def test_puntata(self):
        """Prima si guarda; la musica serve se i titoli non si vedono."""
        def at(end, heard=None):
            """Una puntata di 20 minuti che finisce cosi', con la sigla finale che parte a 'heard'."""
            video = "n" * (600 - len(end)) + end
            with mock.patch.object(sigle, "frame_kinds", lambda path, start, length, keys:
                                   video[round(start / 2):round((start + length) / 2)]):
                return sigle.episode_credits("x", 1200, lambda: heard)
        self.assertEqual(at("c" * 20, 1100), 1160)
        self.assertEqual(at("n" * 20, 1150), 1150)              # titoli sopra ad altre immagini
        self.assertIsNone(at("n" * 20))
        self.assertIsNone(at("c" * 15 + "n" * 45, 1080))        # titoli, e poi una scena di un minuto e mezzo
        self.assertIsNone(at("c" * 15 + "n" * 45, 1050))        # ...con la musica che parte prima dei titoli
        self.assertEqual(at("cc" + "n" * 45, 1080), 1080)       # due luci in una scena buia non sono titoli

    def test_senza_vedere_non_si_segna(self):
        """Le immagini non si leggono, o qualcuno comincia a guardare durante la seconda occhiata."""
        for seen in ([None], [(1100, "n" * 50), None]):
            with mock.patch.object(sigle, "look_back", side_effect=seen):
                self.assertIsNone(sigle.episode_credits("x", 1200, lambda: 1000))

    @unittest.skipUnless(shutil.which("ffmpeg"), "serve ffmpeg")
    def test_video_vero(self):
        """Una stanza buia fino a 300 s, poi le scritte: un disegno a quadretti fa da lettere."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, "x.mkv")
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=0x0c0c0c:s=384x216:r=6:d=300,noise=alls=20",
                            "-f", "lavfi", "-i", "color=black:s=384x216:r=6:d=60,drawgrid=x=120:y=80:w=8:h=20:t=2:c=white,"
                            "drawbox=y=0:h=80:c=black:t=fill,drawbox=y=130:h=90:c=black:t=fill,drawbox=x=0:w=100:c=black:t=fill,"
                            "drawbox=x=300:w=84:c=black:t=fill",
                            "-filter_complex", "[0][1]concat=n=2:v=1", "-c:v", "libx264", "-preset", "ultrafast", "-g", "60",
                            str(path)], check=True, timeout=60)
            self.assertAlmostEqual(sigle.episode_credits(path, 360, None), 300, delta=2)
            self.assertEqual(sigle.frame_kinds(path, 280, 40), "n" * 10 + "c" * 10)


if __name__ == "__main__":
    unittest.main()
