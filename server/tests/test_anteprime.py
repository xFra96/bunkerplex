"""Anteprime sulla barra del tempo. Avvio (da server/): python -m unittest tests.test_anteprime
Serve ffmpeg. Il video di prova cambia colore ogni 5 secondi: dall'immagine si capisce di quando e'."""
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

COLORI = ["red", "lime", "blue"]


def colore(jpeg):
    """Il colore dell'immagine: quello dei tre che pesa di piu'."""
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24",
                          "pipe:1"], input=jpeg, capture_output=True).stdout
    return COLORI[max(range(3), key=lambda i: out[i])]


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "serve ffmpeg")
class Anteprime(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.film = {}
        for ext in ("mkv", "mp4", "ts", "avi"):
            f = os.path.join(cls.dir, "prova." + ext)
            # gli AVI non dicono l'ora di ogni fotogramma: con i fotogrammi B la copia si rifiutava
            codec = "mpeg4" if ext == "avi" else "libx264"
            pezzi = [x for c in COLORI for x in ("-f", "lavfi", "-i", f"color={c}:s=640x360:r=24:d=5")]
            subprocess.run(["ffmpeg", "-v", "error", "-y", *pezzi, "-filter_complex", "concat=n=3:v=1,format=yuv420p",
                            "-c:v", codec, "-g", "48", "-bf", "2", f], check=True)
            cls.film[ext] = dict(app.probe(f), id=1, path=f, size=os.path.getsize(f))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_l_immagine_e_del_punto_chiesto(self):
        for ext, r in self.film.items():
            for t, c in ((0, "red"), (3, "red"), (7.5, "lime"), (12.5, "blue")):
                with self.subTest(ext=ext, t=t):
                    pic = app.frame_jpeg(r, t, 320)
                    self.assertTrue(pic.startswith(b"\xff\xd8"))
                    self.assertEqual(colore(pic), c)

    def test_la_risposta(self):
        with mock.patch.object(app, "get_item", return_value=self.film["mkv"]), mock.patch.object(app, "db"):
            r = app.frame(1, t=12.5)
            self.assertEqual((r.media_type, colore(r.body)), ("image/jpeg", "blue"))
            # prima dell'inizio e oltre la fine: il primo e l'ultimo punto
            self.assertEqual(colore(app.frame(1, t=-30).body), "red")
            self.assertEqual(colore(app.frame(1, t=9999).body), "blue")

    def test_file_che_non_c_e(self):
        manca = dict(self.film["mkv"], path=os.path.join(self.dir, "manca.mkv"))
        self.assertEqual(app.frame_jpeg(manca, 3, 320), b"")
        with mock.patch.object(app, "get_item", return_value=manca), mock.patch.object(app, "db"):
            with self.assertRaises(app.HTTPException) as e:
                app.frame(1, t=3)
            self.assertEqual(e.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
