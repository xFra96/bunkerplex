"""Filtri delle raccolte: HDR e lingue letti dai file (anche i sottotitoli accanto al video),
uniti per le serie, e durata media delle puntate.
Avvio (da server/): python -m unittest tests.test_filtri_raccolte"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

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
        t = app.probe(p)
        self.assertEqual(t["hdr"], "")
        self.assertEqual(t["alangs"], "ita,eng")
        self.assertEqual(t["slangs"], "eng,ita")
        self.assertEqual([t["vcodec"], t["acodec"], t["pix"], t["width"], t["height"], t["fps"]],
                         ["h264", "aac", "yuv420p", 64, 36, 25])
        self.assertAlmostEqual(t["duration"], 1, delta=0.2)
        t = json.loads(t["tracks"])
        self.assertEqual([(a["lang"], a["codec"], a["channels"]) for a in t["audio"]], [("ita", "aac", 1), ("eng", "aac", 1)])
        self.assertEqual([(x["lang"], x["codec"], x["forced"]) for x in t["subs"]], [("eng", "subrip", False)])

    def test_hdr10(self):
        p = os.path.join(self.dir, "hdr.mkv")
        try:
            video(p, hdr=True)
        except subprocess.CalledProcessError:
            self.skipTest("ffmpeg senza libx265")
        self.assertEqual(app.probe(p)["hdr"], "HDR10")

    def test_file_sostituito_si_rilegge(self):
        app.init_db()
        p = os.path.join(self.dir, "Film (2021).mkv")
        video(p)
        con = app.db(raw=True)
        try:
            con.execute("DELETE FROM items")
            con.execute("INSERT INTO items(id, kind, path, title, size) VALUES(5, 'movie', ?, 'Film', 1)", (p,))
            con.commit()

            def letto():
                return app.file_info(con.execute("SELECT * FROM items WHERE id=5").fetchone())
            r = letto()
            self.assertEqual((r["size"], r["vcodec"]), (os.path.getsize(p), "h264"))
            self.assertEqual([a["label"] for a in app.audio_tracks(r)], ["Italiano · AAC mono", "English · AAC mono"])
            with mock.patch.object(app, "probe") as pt:          # gia' in catalogo: il file non si rilegge
                self.assertEqual(letto()["alangs"], "ita,eng")
            pt.assert_not_called()
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=128x72:d=2", p], check=True)
            self.assertEqual((letto()["width"], app.audio_tracks(letto())), (128, []))
            os.remove(p)                                          # disco scollegato: resta quello che si sa
            self.assertEqual(letto()["width"], 128)
        finally:
            con.close()

    def test_file_illeggibile(self):
        p = os.path.join(self.dir, "rotto.mkv")
        with open(p, "w") as f:
            f.write("niente")
        self.assertEqual(app.probe(p)["vcodec"], "")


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
        with mock.patch.object(app, "is_offline", return_value=True), mock.patch.object(app, "probe") as pt:
            app.reread()
        pt.assert_not_called()
        with mock.patch.object(app, "is_offline", return_value=False), \
                mock.patch.object(app, "probe", return_value=dict(app.UNREADABLE, hdr="HLG", alangs="jpn")), \
                mock.patch("os.path.exists", return_value=True):
            app.reread()
        con = app.db(raw=True)
        try:
            r = con.execute("SELECT hdr, alangs FROM items WHERE id=3").fetchone()
        finally:
            con.close()
        self.assertEqual((r["hdr"], r["alangs"]), ("HLG", "jpn"))


if __name__ == "__main__":
    unittest.main()
