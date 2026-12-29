"""Audio e video in sincrono nella conversione. Avvio (da server/): python -m unittest tests.test_sync
Serve ffmpeg. Il file di prova ha un keyframe ogni 10 s, un lampo bianco nel video e
un bip nell'audio a ogni secondo esatto: dopo un salto lampo e bip devono coincidere."""
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True).stdout


def edges(lines, key, threshold):
    """Istanti in cui il valore 'key' supera la soglia (fronte di salita)."""
    t, out, prev = None, [], False
    for line in lines.splitlines():
        m = re.search(r"pts_time:([\d.]+)", line)
        if m:
            t = float(m.group(1))
        elif line.startswith(key):
            v = line.split("=")[1]
            on = "inf" not in v and float(v) > threshold
            if on and not prev:
                out.append(t)
            prev = on
    return out


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg non installato")
class TranscodeSync(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.src = os.path.join(cls.dir, "prova.mkv")
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y",
             "-f", "lavfi", "-i", "color=black:s=160x120:r=24000/1001,"
                                  "geq=lum='if(lt(mod(T\\,1)\\,0.042)\\,255\\,0)':cb=128:cr=128",
             "-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t\\,1)\\,0.05)\\,sin(2*PI*1000*t)\\,0)':s=48000:c=5.1",
             "-t", "70", "-map", "0", "-map", "1", "-c:v", "libx264", "-g", "240", "-bf", "2",
             "-c:a", "aac", cls.src], check=True)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def convert(self, start, height=0):
        """Il comando ffmpeg del server, scritto su file invece che mandato al player."""
        row = dict(app.probe(self.src), id=1, path=self.src, size=os.path.getsize(self.src))
        seen = {}

        def fake_popen(cmd, **kw):
            seen["cmd"] = cmd
            raise RuntimeError("fermo")

        with mock.patch.object(app, "get_item", return_value=row), \
                mock.patch.object(app, "db", return_value=mock.Mock()), \
                mock.patch.object(app.subprocess, "Popen", fake_popen):
            with self.assertRaises(RuntimeError):
                app.run_transcode(1, start=start, height=height)
        cmd = seen["cmd"]
        cmd = cmd[cmd.index("ffmpeg"):]
        out = os.path.join(self.dir, "out.mp4")
        cmd[-1] = out
        cmd[cmd.index("-i"):cmd.index("-i")] = ["-y"]
        subprocess.run(cmd[:cmd.index("-movflags")] + ["-t", "15"] + cmd[cmd.index("-movflags"):],
                       check=True)
        return cmd, out

    def check_sync(self, out):
        # Nessun "buco" iniziale nell'audio: il browser lo ignorerebbe e l'audio andrebbe in anticipo
        durs = run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries",
                    "packet=duration_time", "-of", "csv=p=0", "-read_intervals", "%+3", out]).split()
        self.assertTrue(all(float(d) < 0.1 for d in durs if d != "N/A"), durs[:5])
        flashes = edges(run(["ffmpeg", "-v", "quiet", "-i", out, "-t", "6", "-an", "-vf",
                             "signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-",
                             "-f", "null", "-"]), "lavfi.signalstats.YAVG", 100)
        beeps = edges(run(["ffmpeg", "-v", "quiet", "-i", out, "-t", "6", "-vn", "-af",
                           "astats=metadata=1:reset=1:length=0.01,"
                           "ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
                           "-f", "null", "-"]), "lavfi.astats.Overall.RMS_level", -30)
        self.assertGreaterEqual(len(flashes), 3)
        self.assertGreaterEqual(len(beeps), 3)
        for f in flashes[1:4]:
            near = min(beeps, key=lambda b: abs(b - f))
            self.assertLess(abs(near - f), 0.08, (flashes, beeps))

    def test_salto_con_video_copiato(self):
        cmd, out = self.convert(47.3)
        self.assertIn("-noaccurate_seek", cmd)
        self.check_sync(out)

    def test_inizio(self):
        cmd, out = self.convert(0)
        self.assertNotIn("-noaccurate_seek", cmd)
        self.check_sync(out)

    def test_browser_riceve_stereo_dal_5_1(self):
        args = app.audio_plan({"codec": "aac", "channels": 6, "layout": "5.1"}, "")
        self.assertIn("pan=stereo", " ".join(args))

    def test_in_aac_il_5_1_dice_quanti_canali_sono(self):
        """Il 5.1 di AC3, E-AC3 e DTS e' «5.1(side)»: in AAC usciva con «0 canali», che molti lettori non leggono."""
        for layout, channels in (("5.1(side)", 6), ("5.1", 6), ("5.0(side)", 5), ("7.1", 8)):
            args = app.audio_plan({"codec": "ac3", "channels": channels, "layout": layout}, "aac")
            aac = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"anullsrc=cl={layout}:r=48000", "-t", "0.2",
                                  *args, "-f", "adts", "pipe:1"], capture_output=True, check=True).stdout
            self.assertEqual((aac[2] & 1) << 2 | aac[3] >> 6, 6, layout)       # i canali, come li dice ogni pezzo di AAC


class LineaCaduta(unittest.TestCase):
    def test_una_conversione_non_si_riprende_a_meta(self):
        """Chrome la richiede «dal byte N»: se gli torna l'inizio resta fermo finche' non riarriva li'."""
        def chiede(pezzo):
            with mock.patch.object(app, "run_transcode", return_value="il video"):
                return app.transcode(1, mock.Mock(headers={"range": pezzo} if pezzo else {}))
        for pezzo in ("", "bytes=0-", "bytes=0-1"):
            self.assertEqual(chiede(pezzo), "il video", pezzo)
        for pezzo in ("bytes=1-", "bytes=33092273-"):
            with self.assertRaises(app.HTTPException) as no:
                chiede(pezzo)
            self.assertNotEqual(no.exception.status_code, 416)       # per Chrome sarebbe la fine del film


if __name__ == "__main__":
    unittest.main()
