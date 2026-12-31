"""Registro dei problemi di riproduzione e 4K per i dispositivi che non lo leggono.
Avvio (da server/): python -m unittest tests.test_registro"""
import asyncio
import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
import registro  # noqa: E402


def film(w, h, vcodec="h264", pix="yuv420p", path="/x.mkv"):
    return {"id": 7, "width": w, "height": h, "vcodec": vcodec, "pix": pix, "path": path,
            "acodec": "aac", "duration": 60, "size": 1000, "hdr": None, "tracks": None}


class Registro(unittest.TestCase):
    def test_scrive_e_rilegge_dalla_piu_recente(self):
        d = Path(tempfile.mkdtemp())
        registro.add(d, "uno", title="A", vuoto="")
        registro.add(d, "due")
        rows = registro.rows(d)
        self.assertEqual([x["ev"] for x in rows], ["due", "uno"])
        self.assertNotIn("vuoto", rows[1])

    def test_si_accorcia(self):
        d = Path(tempfile.mkdtemp())
        with mock.patch.object(registro, "TRIM_AT", 2000), mock.patch.object(registro, "KEEP", 10):
            for n in range(200):
                registro.add(d, "e", n=n, x="x" * 40)
            self.assertEqual(registro.rows(d)[0]["n"], 199)
        self.assertLess((d / "registro-video.jsonl").stat().st_size, 3000)

    def test_tempi_di_avvio_per_dispositivo(self):
        d = Path(tempfile.mkdtemp())
        for secs, net in ((1.0, None), (3.2, None), (1.4, None), (2.5, True)):
            registro.add(d, "video partito", info=True, device="TV", net=net, seconds=secs)
        registro.add(d, "video partito", info=True, device="PC", seconds=0.5)
        registro.add(d, "errore del player", device="PC")
        old = {"t": 1, "ev": "video partito", "device": "PC", "seconds": 90}
        with (d / "registro-video.jsonl").open("a") as f:
            f.write(json.dumps(old) + "\n")
        self.assertEqual(registro.starts(d)[0], {"device": "TV", "net": False, "count": 3, "seconds": 1.4, "worst": 3.2})
        self.assertEqual({(x["device"], x["net"], x["count"]) for x in registro.starts(d)},
                         {("TV", False, 3), ("TV", True, 1), ("PC", False, 1)})
        self.assertEqual(len(registro.rows(d, problems=True)), 2)      # l'avvio non e' un problema

    def test_una_riga_arrivata_tardi_dice_quando_e_successo(self):
        """Il server non rispondeva, e il player gli ha detto della fermata solo quando e' tornato."""
        def ora(**body):
            return app.player_told(body, mock.Mock(headers={})).get("t")
        self.assertAlmostEqual(ora(error="Fermo da 26 s", late=200), time.time() - 200, delta=2)
        for late in (0, -5, "200", None, 10 ** 9):
            self.assertIsNone(ora(error="Fermo da 26 s", late=late))      # adesso (lo mette il registro)

    def test_conversione_fallita_con_errore_di_ffmpeg(self):
        with tempfile.NamedTemporaryFile(suffix=".mkv") as f:
            f.write(b"non e' un video" * 50)
            f.flush()
            r = film(3840, 2160, "hevc", "yuv420p10le", f.name)

            async def giro():
                async for _ in app.run_transcode(7).body_iterator:
                    pass
            with mock.patch.object(app, "get_item", return_value=r), mock.patch.object(registro, "add") as add:
                asyncio.run(giro())
        self.assertEqual(add.call_args[0][1], "conversione fallita")
        self.assertIn("Invalid data", add.call_args[1]["ffmpeg"])


class Video4K(unittest.TestCase):
    def test_h264_4k_si_rimpicciolisce(self):
        vargs, heavy = app.transcode_plan(film(3840, 2160))
        self.assertTrue(heavy)
        self.assertIn("libx264", vargs)

    def test_h264_4k_si_copia_se_il_dispositivo_lo_legge(self):
        self.assertFalse(app.transcode_plan(film(3840, 2160), vcopy=True)[1])

    def test_4k_cinemascope_sta_in_full_hd(self):
        """2 single a nozze, 3840x1632: usciva 2540x1080 e la TV Full HD dava errore."""
        for w, h, atteso in ((3840, 1632, "1920,816"), (3840, 2160, "1920,1080"),
                             (1440, 1080, "1440,1080"), (640, 480, "640,480")):
            out = subprocess.run(
                ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=s={w}x{h}:d=0.1:r=10", "-frames:v", "1",
                 "-vf", app.fit_box(1080), "-c:v", "ffv1", "-f", "matroska", "pipe:1"],
                capture_output=True, check=True).stdout
            size = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0",
                                   "-i", "pipe:0"], input=out, capture_output=True, check=True).stdout
            self.assertEqual(size.decode().strip(), atteso)

    def test_h264_1080_si_copia_sempre(self):
        self.assertFalse(app.transcode_plan(film(1920, 1080))[1])

    def test_ospite_l_indirizzo_di_conversione_risponde(self):
        self.assertEqual(app.friend_convert().status_code, 200)
        self.assertIn("/api/friend/convert", [getattr(x, "path", "") for x in app.app.routes])


if __name__ == "__main__":
    unittest.main()
