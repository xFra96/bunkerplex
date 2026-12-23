"""Sottotitoli dopo un salto: spostati dal punto da cui riparte davvero il video.
Avvio (da server/): python -m unittest tests.test_sottotitoli_salto"""
import os
import shutil
import subprocess
import tempfile
import unittest
import unittest.mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class TempiSenzaOre(unittest.TestCase):
    def test_vtt_di_ffmpeg_sotto_l_ora(self):
        t = ("WEBVTT\n\n00:05.297 --> 00:06.924\nPrima\n\n10:30.000 --> 10:32.500\nDopo\n\n"
             "59:59.000 --> 01:00:03.000\nA cavallo\n")
        out = app.shift_vtt(t, 600)
        self.assertNotIn("Prima", out)
        self.assertIn("00:00:30.000 --> 00:00:32.500\nDopo", out)
        self.assertIn("00:49:59.000 --> 00:50:03.000\nA cavallo", out)

    def test_con_le_ore_come_prima(self):
        out = app.shift_vtt("WEBVTT\n\n01:00:10.000 --> 01:00:12.000\nCiao\n", 3600)
        self.assertIn("00:00:10.000 --> 00:00:12.000", out)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "servono ffmpeg e ffprobe")
class VideoCopiato(unittest.TestCase):
    def test_keyframe_prima_del_salto(self):
        """Il punto detto e' quello da cui il video copiato parte davvero, anche a ridosso di un
        keyframe (coi fotogrammi B ffmpeg riparte da quello ancora prima)."""
        with tempfile.TemporaryDirectory() as d:
            f, out = os.path.join(d, "v.mkv"), os.path.join(d, "copia.mp4")
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=d=30:s=160x120:r=10",
                            "-c:v", "libx264", "-g", "50", "-keyint_min", "50", "-sc_threshold", "0", f], check=True)
            for t, k in ((13.0, 10), (15.0, 10), (15.2, 15), (22.0, 20)):
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-noaccurate_seek", "-ss", str(t), "-i", f, "-c", "copy",
                                "-avoid_negative_ts", "make_zero", out], check=True)
                self.assertAlmostEqual(app.probe(out)["duration"], 30 - k, delta=0.25)
                self.assertAlmostEqual(app.keyframe_before(f, t), k, places=1)

    def test_ricodificato_parte_dal_punto_esatto(self):
        r = {"vcodec": "hevc", "pix": "yuv420p10le", "path": "/non/esiste.mkv"}
        with unittest.mock.patch.object(app, "transcode_plan", return_value=([], True)):
            self.assertEqual(app.real_start(r, 66.7, 0), 66.7)
        with unittest.mock.patch.object(app, "transcode_plan", return_value=([], False)), \
                unittest.mock.patch.object(app, "keyframe_before", return_value=64.565):
            self.assertEqual(app.real_start(r, 66.7, 1), 64.565)
            with unittest.mock.patch.object(app, "get_video", return_value=r):
                self.assertEqual(app.keyframe(1, 66.7, 1), {"start": 64.565})


class QualitaRidotta(unittest.TestCase):
    """Con qualita' ridotta (height) il video si rifa' e parte dal punto esatto."""
    R = {"vcodec": "h264", "pix": "yuv420p", "path": "/x.mkv", "width": 1920, "height": 1080}

    def offset(self, height, cap=0):
        with unittest.mock.patch.object(app, "keyframe_before", return_value=593.3), \
                unittest.mock.patch.object(app, "guest_cap_height", return_value=cap), \
                unittest.mock.patch.object(app, "uplink_plan", side_effect=lambda r, h, v: ([], h < 1080)):
            return app.real_start(self.R, 600.0, 0, height)

    def test_piena_dal_keyframe(self):
        self.assertEqual(self.offset(0), 593.3)

    def test_ridotta_dal_punto_esatto(self):
        self.assertEqual(self.offset(720), 600.0)

    def test_ospite_col_tetto(self):
        self.assertEqual(self.offset(0, cap=720), 600.0)
