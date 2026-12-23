"""File che ci sono ma non sono un video: copie o scaricamenti rimasti a meta'.
Avvio (da server/): python -m unittest tests.test_file_rovinati . Serve ffmpeg."""
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def crea(dest, *codec, extra=()):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180:r=10:d=2", *extra, *codec, dest], check=True)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "serve ffmpeg")
class FileRovinati(unittest.TestCase):
    def setUp(self):
        app.init_db()
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.addCleanup(app.broken.clear)
        self.con = app.db()
        self.addCleanup(self.con.close)
        self.addCleanup(lambda: (self.con.execute("DELETE FROM items WHERE path LIKE ?", (self.dir + "/%",)), self.con.commit()))

    def titolo(self, nome):
        """Un film appena trovato nella raccolta, letto come fa scan()."""
        path = os.path.join(self.dir, nome)
        n = self.con.execute("INSERT INTO items(kind, path, title, size) VALUES('movie',?,?,?)",
                             (path, nome, os.path.getsize(path))).lastrowid
        app.save_probe(self.con, n, app.probe(path) or app.UNREADABLE)
        return n

    def riga(self, n):
        return self.con.execute("SELECT * FROM items WHERE id=?", (n,)).fetchone()

    def test_si_dice_e_torna_buono_da_solo(self):
        path = os.path.join(self.dir, "film.mkv")
        with open(path, "wb") as f:
            f.truncate(1 << 20)                       # lo spazio e' riservato, i dati non sono mai arrivati
        n = self.titolo("film.mkv")
        app.read_broken(self.con)
        guasto = app.missing_file(self.riga(n))
        self.assertEqual((guasto["broken"], guasto["unplugged"]), (True, False))
        self.assertIn("copia nuova", guasto["message"])
        d = app.item_json(self.riga(n))
        self.assertEqual((d["offline"], d["broken"]), (True, True))
        self.assertEqual(os.path.basename(d["where"]), "film.mkv")
        self.assertNotEqual(d["where"], "film.mkv")
        # l'ospite vede il nome del file, non le cartelle del PC
        ospite = app.CURRENT.set({"id": 2, "guest": True})
        self.assertEqual(app.missing_file(self.riga(n))["where"], "film.mkv")
        app.CURRENT.reset(ospite)
        # la copia finisce: stesso nome e stesso peso, cambia solo la data
        crea(path, "-c:v", "libx264")
        with open(path, "ab") as f:
            f.truncate(1 << 20)
        os.utime(path, (1, 1))
        app.read_broken(self.con)
        self.assertIsNone(app.missing_file(self.riga(n)))
        self.assertEqual(self.riga(n)["vcodec"], "h264")
        self.assertNotIn("offline", app.item_json(self.riga(n)))

    def test_si_rilegge_solo_quando_cambia(self):
        with open(os.path.join(self.dir, "a.mkv"), "wb") as f:
            f.write(os.urandom(4096))
        n = self.titolo("a.mkv")
        app.read_broken(self.con)
        with mock.patch.object(app, "probe", side_effect=AssertionError("non e' cambiato")):
            app.read_broken(self.con)
        # il disco si scollega: del file non si sa piu' niente
        os.unlink(os.path.join(self.dir, "a.mkv"))
        app.read_broken(self.con)
        self.assertNotIn(n, app.broken)
        self.assertFalse(app.missing_file(self.riga(n))["broken"])

    def test_filmini_mjpeg_e_copertine(self):
        # le vecchie fotocamere fanno video a immagini jpeg: sono video
        avi = os.path.join(self.dir, "vacanze.avi")
        crea(avi, "-c:v", "mjpeg", "-pix_fmt", "yuvj420p")
        self.assertEqual(app.probe(avi)["vcodec"], "mjpeg")
        # la copertina dentro il file invece no
        mp4 = os.path.join(self.dir, "copertina.mp4")
        jpg = os.path.join(self.dir, "c.jpg")
        crea(jpg, "-frames:v", "1")
        crea(mp4, "-map", "1", "-map", "0", "-c:v:0", "mjpeg", "-disposition:v:0", "attached_pic", "-c:v:1", "libx264", extra=("-i", jpg))
        self.assertEqual(app.probe(mp4)["vcodec"], "h264")


if __name__ == "__main__":
    unittest.main()
