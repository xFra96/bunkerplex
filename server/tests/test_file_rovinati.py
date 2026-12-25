"""File che ci sono ma non sono un video intero: copie o scaricamenti rimasti a meta'.
Avvio (da server/): python -m unittest tests.test_file_rovinati . Serve ffmpeg."""
import os
import shutil
import subprocess
import tempfile
import time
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

        def svuota():                     # anche prima di cominciare: un'altra prova puo' aver lasciato dei titoli
            self.con.execute("DELETE FROM items")
            self.con.commit()
        svuota()
        self.addCleanup(svuota)

    def titolo(self, nome):
        """Un film appena trovato nella raccolta, letto come fa scan()."""
        path = os.path.join(self.dir, nome)
        n = self.con.execute("INSERT INTO items(kind, path, title, size) VALUES('movie',?,?,?)",
                             (path, nome, os.path.getsize(path))).lastrowid
        app.save_probe(self.con, n, app.probe(path))
        return n

    def riga(self, n):
        return self.con.execute("SELECT * FROM items WHERE id=?", (n,)).fetchone()

    def test_si_dice_e_torna_buono_da_solo(self):
        path = os.path.join(self.dir, "film.mkv")
        with open(path, "wb") as f:
            f.truncate(1 << 20)                       # lo spazio e' riservato, i dati non sono mai arrivati
        n = self.titolo("film.mkv")
        app.read_broken()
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
            f.write(os.urandom((1 << 20) - f.tell()))
        os.utime(path, (1, 1))
        app.read_broken()
        self.assertIsNone(app.missing_file(self.riga(n)))
        self.assertEqual(self.riga(n)["vcodec"], "h264")
        self.assertNotIn("offline", app.item_json(self.riga(n)))

    def test_si_rilegge_solo_quando_cambia(self):
        with open(os.path.join(self.dir, "a.mkv"), "wb") as f:
            f.write(os.urandom(4096))
        n = self.titolo("a.mkv")
        app.read_broken()
        with mock.patch.object(app, "probe", side_effect=AssertionError("non e' cambiato")):
            app.read_broken()
        # il disco si scollega: del file non si sa piu' niente
        os.unlink(os.path.join(self.dir, "a.mkv"))
        app.read_broken()
        self.assertNotIn(n, app.broken)
        self.assertFalse(app.missing_file(self.riga(n))["broken"])

    def test_se_ha_sbagliato_il_disco_si_riprova(self):
        """Il file e' buono, ma quando si e' letto il disco dava errore: non resta segnato rovinato per sempre."""
        crea(os.path.join(self.dir, "b.mkv"), "-c:v", "libx264")
        n = self.titolo("b.mkv")
        app.save_probe(self.con, n, app.UNREADABLE)
        with mock.patch.object(app, "probe", return_value=dict(app.UNREADABLE)):
            app.read_broken()
        app.read_broken()
        self.assertTrue(app.missing_file(self.riga(n))["broken"])          # lo stesso giorno non si insiste
        with mock.patch("scansione.time.time", return_value=time.time() + 86400):
            app.read_broken()
        self.assertIsNone(app.missing_file(self.riga(n)))
        self.assertEqual(self.riga(n)["vcodec"], "h264")

    def intero(self, nome):
        """Un film buono; per la prova un buco e' piccolo, perche' il film pesa poco."""
        piccolo = mock.patch("video.HOLE", 512)
        piccolo.start()
        self.addCleanup(piccolo.stop)
        path = os.path.join(self.dir, nome)
        crea(path, "-c:v", "libx264")
        with open(path, "rb") as f:
            return path, f.read()

    def buca(self, path, start, end):
        """Quel pezzo del file (da 0 a 1) non e' mai arrivato: si legge come zeri."""
        size = os.path.getsize(path)
        with open(path, "r+b") as f:
            f.seek(int(size * start))
            f.write(bytes(int(size * end) - f.tell()))

    def test_copia_che_non_arriva_in_fondo(self):
        """L'inizio c'e' (ffprobe lo trova buono), la fine sono zeri: Windows riserva subito tutto lo spazio."""
        path, intero = self.intero("lungo.mkv")
        self.buca(path, 1 / 3, 1)
        ora = time.time()
        self.assertTrue(app.copying(path, ora - 600))                 # sta ancora arrivando: non entra in catalogo
        self.assertFalse(app.copying(path, ora - app.COPY_MAX_SEC))    # non arrivera' piu': entra, e si dice che e' rovinato
        n = self.titolo("lungo.mkv")
        app.read_broken()
        self.assertTrue(app.missing_file(self.riga(n))["broken"])
        # la copia finisce: prende la data del file di partenza
        with open(path, "r+b") as f:
            f.write(intero)
        os.utime(path, (1, 1))
        app.read_broken()
        self.assertIsNone(app.missing_file(self.riga(n)))
        self.assertEqual(self.riga(n)["vcodec"], "h264")
        self.assertFalse(app.copying(path, ora - 600))
        self.assertTrue(app.copying(path, ora))

    def test_buchi_nel_mezzo(self):
        """Uno scaricamento a pezzi: l'inizio e la fine ci sono, in mezzo no."""
        path, _ = self.intero("buchi.mkv")
        self.assertEqual(app.probe(path)["vcodec"], "h264")
        self.buca(path, .4, .6)
        self.assertEqual(app.probe(path)["vcodec"], "")
        # un file troppo piccolo per avere un buco non e' rovinato
        corto = os.path.join(self.dir, "corto.mkv")
        with open(corto, "wb") as f:
            f.write(bytes(100))
        self.assertFalse(app.has_holes(corto))

    def test_il_catalogo_di_prima_si_rilegge_una_volta(self):
        """Entrati quando si guardava solo l'inizio del file: quello rovinato si scopre da solo."""
        path, _ = self.intero("rovinato.mkv")
        shutil.copy(path, os.path.join(self.dir, "buono.mkv"))
        ids = [self.titolo("rovinato.mkv"), self.titolo("buono.mkv")]
        self.con.execute("UPDATE items SET reader=0")
        self.con.commit()
        self.buca(path, .4, .6)
        app.reread()
        self.assertEqual([app.missing_file(self.riga(n)) is None for n in ids], [False, True])
        with mock.patch.object(app, "probe", side_effect=AssertionError("gia' riletto")):
            app.reread()

    def test_il_disco_che_non_risponde(self):
        """Un disco USB in difficolta' non fa passare per rovinati i film sani, e non blocca la rilettura."""
        self.intero("uno.mkv")
        shutil.copy(os.path.join(self.dir, "uno.mkv"), os.path.join(self.dir, "due.mkv"))
        ids = [self.titolo("uno.mkv"), self.titolo("due.mkv")]
        self.con.execute("UPDATE items SET reader=0")
        self.con.commit()
        muto = mock.patch("video.subprocess.run", side_effect=subprocess.TimeoutExpired("ffprobe", 60))
        with muto as chiamate:
            app.reread()
        self.assertEqual(chiamate.call_count, 1)                       # si smette subito: gli altri al prossimo giro
        self.assertEqual([self.riga(n)["vcodec"] for n in ids], ["h264", "h264"])
        self.assertEqual([app.missing_file(self.riga(n)) for n in ids], [None, None])
        app.reread()
        self.assertEqual([self.riga(n)["reader"] for n in ids], [app.READER] * 2)
        # un film appena arrivato resta da leggere, e si riprova alla lettura dopo
        self.con.execute("UPDATE items SET duration=NULL, vcodec=NULL WHERE id=?", (ids[0],))
        self.con.commit()
        with muto:
            app.read_files()
        self.assertIsNone(self.riga(ids[0])["vcodec"])
        app.read_files()
        self.assertEqual(self.riga(ids[0])["vcodec"], "h264")

    def test_sostituito_da_una_copia_rovinata(self):
        """Il film era buono, al suo posto ne arriva un altro con lo stesso nome e dei pezzi mancanti."""
        path, _ = self.intero("cambiato.mkv")
        n = self.titolo("cambiato.mkv")
        self.con.execute("UPDATE items SET size=? WHERE id=?", (os.path.getsize(path), n))
        self.con.commit()
        with mock.patch.object(app, "video_problem") as riga, mock.patch.object(app, "sigle_now") as cerca:
            self.assertEqual(app.play(n, ready=1)["vcodec"], "h264")      # la pagina del titolo si prepara: non e' un Play
            self.assertEqual((riga.call_count, cerca.call_count), (0, 0))
            self.assertEqual(app.play(n, ver="3.40.0")["vcodec"], "h264")
            self.assertEqual((riga.call_count, cerca.call_count, riga.call_args.kwargs["app"]), (1, 1, "3.40.0"))
        with open(path, "ab") as f:
            f.write(os.urandom(4096))
        self.buca(path, .4, .6)
        risposta = app.play(n)
        self.assertEqual(risposta.status_code, 404)
        self.assertIn("rovinato", risposta.body.decode())

    def test_si_annuncia_quando_arriva_la_copia_buona(self):
        path, intero = self.intero("annuncio.mkv")
        self.buca(path, .5, 1)
        n = self.titolo("annuncio.mkv")
        self.con.execute("DELETE FROM notice_wait")
        self.con.execute("INSERT INTO notice_wait(item_id, user_id, t) VALUES(?,1,?)", (n, time.time()))
        self.con.commit()
        with mock.patch("notifiche.queue_notice") as avviso, mock.patch("notifiche.friends_shared", return_value=False):
            app.flush_new_titles(force=True)
            avviso.assert_not_called()
            with open(path, "wb") as f:
                f.write(intero)
            app.read_broken()
            app.flush_new_titles(force=True)
            self.assertEqual(avviso.call_args[0][1]["title"], "Nuovo film")
            app.flush_new_titles(force=True)
            avviso.assert_called_once()

    def test_solo_audio(self):
        """Senza immagini non e' un film. La durata letta da un file cosi' diceva 20 ore: in catalogo si corregge."""
        path = os.path.join(self.dir, "solo_audio.mkv")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=2", path], check=True)
        n = self.titolo("solo_audio.mkv")
        self.assertEqual(self.riga(n)["duration"], 0)
        self.con.execute("UPDATE items SET duration=73625 WHERE id=?", (n,))
        self.con.commit()
        app.read_broken()
        self.assertTrue(app.missing_file(self.riga(n))["broken"])
        self.assertEqual(self.riga(n)["duration"], 0)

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
