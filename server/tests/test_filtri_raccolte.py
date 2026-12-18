"""Filtri delle raccolte: HDR e lingue letti dai file (anche i sottotitoli accanto al video),
uniti per le serie, e durata media delle puntate.
Avvio (da server/): python -m unittest tests.test_filtri_raccolte"""
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402

FFMPEG = shutil.which("ffmpeg") and shutil.which("ffprobe")


def video(path, hdr=False):
    """Un secondo di video con audio italiano e inglese e sottotitoli inglesi nel file."""
    srt = path + ".src.srt"
    with open(srt, "w") as f:
        f.write("1\n00:00:00,000 --> 00:00:01,000\nCiao\n")
    # i colori anche dentro il flusso HEVC (x265-params): alcune versioni di ffmpeg non
    # copiano -color_trc nel file e il test vedeva un video SDR
    color = ["-x265-params", "log-level=none:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc", "-color_trc", "smpte2084", "-color_primaries", "bt2020", "-colorspace", "bt2020nc"] if hdr else []
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x36:d=1",
                    "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono",
                    "-i", srt, "-map", "0", "-map", "1", "-map", "2", "-map", "3", "-t", "1",
                    "-c:v", "libx264" if not hdr else "libx265", *color, "-c:a", "aac", "-c:s", "srt",
                    "-metadata:s:a:0", "language=ita", "-metadata:s:a:1", "language=eng",
                    "-metadata:s:s:0", "language=eng", path], check=True)
    os.remove(srt)


@unittest.skipUnless(FFMPEG, "serve ffmpeg")
class Tracce(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_lingue_e_sottotitoli_accanto(self):
        p = os.path.join(self.dir, "Film (2020).mkv")
        video(p)
        open(os.path.join(self.dir, "Film (2020).it.srt"), "w").close()
        open(os.path.join(self.dir, "Film (2020).ita.forced.srt"), "w").close()
        t = app.probe_tracks(p)
        self.assertEqual(t["hdr"], "")
        self.assertEqual(t["alangs"], "ita,eng")
        self.assertEqual(t["slangs"], "eng,ita")

    def test_hdr10(self):
        p = os.path.join(self.dir, "hdr.mkv")
        try:
            video(p, hdr=True)
        except subprocess.CalledProcessError:
            self.skipTest("ffmpeg senza libx265")
        self.assertEqual(app.probe_tracks(p)["hdr"], "HDR10")

    def test_file_illeggibile(self):
        p = os.path.join(self.dir, "rotto.mkv")
        with open(p, "w") as f:
            f.write("niente")
        self.assertIsNone(app.probe_tracks(p))


class Serie(unittest.TestCase):
    def setUp(self):
        app.init_db()
        con = app.db(raw=True)
        for t in ("items", "shows"):
            con.execute(f"DELETE FROM {t}")
        con.execute("INSERT INTO shows(id, folder, title, library_id) VALUES(1, '/s', 'Serie', 1)")
        for n, (dur, hdr, al, sl) in enumerate([(1500, "", "ita", ""), (1700, "DV,HDR10", "ita,eng", "eng"),
                                                (0, None, None, None)], 1):
            con.execute("INSERT INTO items(id, kind, path, title, show_id, season, episode, duration, hdr, alangs, slangs, "
                        "library_id) VALUES(?, 'episode', ?, 'Ep', 1, 1, ?, ?, ?, ?, ?, 1)",
                        (n, f"/s/{n}.mkv", n, dur, hdr, al, sl))
        con.commit()
        con.close()

    def test_unione_degli_episodi(self):
        con = app.db(raw=True)
        try:
            d = app.show_json(con, con.execute("SELECT * FROM shows WHERE id=1").fetchone())
        finally:
            con.close()
        self.assertEqual(d["ep_duration"], 1600)
        self.assertEqual(d["hdr"], "DV,HDR10")
        self.assertEqual(d["alangs"], "ita,eng")
        self.assertEqual(d["slangs"], "eng")

    def test_riempimento_salta_i_dischi_scollegati(self):
        with mock.patch.object(app, "is_offline", return_value=True), mock.patch.object(app, "probe_tracks") as pt:
            app.tracks_fill()
        pt.assert_not_called()
        with mock.patch.object(app, "is_offline", return_value=False), \
                mock.patch.object(app, "probe_tracks", return_value={"hdr": "HLG", "alangs": "jpn", "slangs": ""}), \
                mock.patch("os.path.exists", return_value=True):
            app.tracks_fill()
        con = app.db(raw=True)
        try:
            r = con.execute("SELECT hdr, alangs FROM items WHERE id=3").fetchone()
        finally:
            con.close()
        self.assertEqual((r["hdr"], r["alangs"]), ("HLG", "jpn"))


if __name__ == "__main__":
    unittest.main()
