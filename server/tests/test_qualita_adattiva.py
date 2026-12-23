"""Qualita' adattiva online: elenco HLS a piu' qualita', pezzi convertiti a richiesta
su una griglia fissa (Francesco 09/12). Avvio (da server/): python -m unittest tests.test_qualita_adattiva"""
import asyncio
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402

MIO = {"id": 1, "linked": True, "libs": []}
OSPITE = {"id": 5, "guest": True, "linked": True, "libs": []}


def titolo(path="/x.mkv", h=1080, dur=40.0):
    return {"id": 7, "path": path, "pix": "yuv420p", "acodec": "aac", "height": h, "width": h * 16 // 9,
            "duration": dur, "vcodec": "h264", "size": 0, "hdr": "", "tracks": None}


class Elenchi(unittest.TestCase):
    def test_qualita_fino_a_quella_del_file(self):
        self.assertEqual(app.abr_rungs(titolo(h=2160)), [1080, 720, 480])
        self.assertEqual(app.abr_rungs(titolo(h=720)), [720, 480])
        self.assertEqual(app.abr_rungs(titolo(h=360)), [480])

    def test_tetto_per_gli_amici(self):
        self.assertEqual(app.abr_rungs(titolo(h=2160), cap=720), [720, 480])

    def test_elenco_principale_parte_da_una_di_mezzo(self):
        m = app.abr_master(titolo(), 2)
        righe = [x for x in m.splitlines() if not x.startswith("#")]
        self.assertEqual(righe, ["a2-v720/index.m3u8", "a2-v1080/index.m3u8", "a2-v480/index.m3u8"])
        self.assertIn("RESOLUTION=1920x1080", m)

    def test_pezzi_da_4_secondi_fino_alla_fine(self):
        pl = app.abr_playlist(titolo(dur=10.5))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:VOD", pl)
        self.assertEqual(pl.count("#EXTINF"), 3)
        self.assertIn("#EXTINF:2.500,\ns00002.ts", pl)
        self.assertTrue(pl.rstrip().endswith("#EXT-X-ENDLIST"))


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "serve ffmpeg")
class Conversione(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.src = os.path.join(cls.tmp, "src.mkv")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "30",
                        "-c:v", "libx264", "-preset", "ultrafast", "-g", "240", "-c:a", "aac", cls.src], check=True)

    def setUp(self):
        app.abr_tokens.clear()
        app.abr_runs.clear()
        app.abr_janitor = None
        self.r = dict(titolo(self.src), size=os.path.getsize(self.src), **app.probe(self.src))
        p = mock.patch.object(app, "get_item", lambda con, i: self.r)
        p.start()
        self.addCleanup(p.stop)
        p3 = mock.patch.object(app, "db", mock.MagicMock)
        p3.start()
        self.addCleanup(p3.stop)
        p2 = mock.patch.object(app, "HLS_DIR", app.Path(self.tmp) / "hls")
        p2.start()
        self.addCleanup(p2.stop)

    def tearDown(self):
        for k in list(app.abr_runs):
            app.abr_stop(k)

    def inizio(self, path):
        out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=start_time",
                              "-of", "csv=p=0", str(path)], capture_output=True, text=True).stdout
        return float(out.split()[0])

    def test_salto_e_cambio_di_qualita_restano_sulla_griglia(self):
        tok = app.CURRENT.set(MIO)
        try:
            app.abr_master_get(7, "abcdefgh-1", 0)
        finally:
            app.CURRENT.reset(tok)

        async def prendi(variante, nome):
            return await app.abr_get(7, "abcdefgh-1", variante, nome)

        loop = asyncio.new_event_loop()
        try:
            ta = self.inizio(loop.run_until_complete(prendi("a0-v720", "s00001.ts")).path)
            b = loop.run_until_complete(prendi("a0-v480", "s00005.ts"))     # salto + qualita' piu' bassa
            tb = self.inizio(b.path)
            self.assertEqual(len(app.abr_runs), 1)       # la conversione a 720p si e' fermata
        finally:
            for k in list(app.abr_runs):
                app.abr_stop(k)
            if app.abr_janitor:
                app.abr_janitor.cancel()
                loop.run_until_complete(asyncio.sleep(0))
            app.abr_janitor = None
            loop.close()
        # Stessa griglia (tempi veri del file + lo stesso spostamento del TS)
        self.assertAlmostEqual(tb - ta, 16.0, delta=0.1)

    def test_ospite_oltre_il_tetto_rifiutato(self):
        tok = app.CURRENT.set(OSPITE)
        try:
            with mock.patch.dict(app.config, {"guest_quality": "720"}):
                m = app.abr_master_get(7, "ospite12-1", 0).body.decode()
                self.assertNotIn("v1080", m)
        finally:
            app.CURRENT.reset(tok)
        loop = asyncio.new_event_loop()
        try:
            with mock.patch.dict(app.config, {"guest_quality": "720"}):
                with self.assertRaises(app.HTTPException):
                    loop.run_until_complete(app.abr_get(7, "ospite12-1", "a0-v1080", "s00000.ts"))
        finally:
            loop.close()


if __name__ == "__main__":
    unittest.main()
