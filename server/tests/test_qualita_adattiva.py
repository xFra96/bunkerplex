"""Qualita' adattiva online: elenco HLS a piu' qualita', pezzi convertiti a richiesta
su una griglia fissa (Francesco 09/12). Avvio (da server/): python -m unittest tests.test_qualita_adattiva"""
import asyncio
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

MIO = {"id": 1, "linked": True, "libs": []}
OSPITE = {"id": 5, "guest": True, "linked": True, "libs": []}


def pc(cores=12):
    """Come se il server avesse quei processori."""
    return mock.patch.multiple(app, CORES=cores, SLOW_PC=cores <= 4)


def titolo(path="/x.mkv", h=1080, dur=40.0):
    return {"id": 7, "path": path, "pix": "yuv420p", "acodec": "aac", "height": h, "width": h * 16 // 9,
            "duration": dur, "vcodec": "h264", "size": 0, "hdr": "", "tracks": None}


class Elenchi(unittest.TestCase):
    def setUp(self):
        p = pc()
        p.start()
        self.addCleanup(p.stop)

    def test_qualita_fino_a_quella_del_file(self):
        self.assertEqual(app.abr_rungs(titolo(h=2160)), [1080, 720, 480, 360])
        self.assertEqual(app.abr_rungs(titolo(h=720)), [720, 480, 360])
        self.assertEqual(app.abr_rungs(titolo(h=360)), [480, 360])

    def test_tetto_per_gli_amici(self):
        self.assertEqual(app.abr_rungs(titolo(h=2160), cap=720), [720, 480, 360])

    def test_un_pc_lento_non_offre_quello_che_non_regge(self):
        hdr = dict(titolo(h=2160), pix="yuv420p10le", hdr="HDR10")
        self.assertEqual(app.abr_rungs(hdr), [1080, 720, 480, 360])
        with pc(8):
            self.assertEqual(app.abr_rungs(titolo(h=2160)), [1080, 720, 480, 360])
            self.assertEqual(app.abr_rungs(hdr), [720, 480, 360])
        with pc(4):
            self.assertEqual(app.abr_rungs(titolo(h=2160)), [720, 480, 360])

    def righe(self, h=1080, **k):
        return [x for x in app.abr_master(titolo(h=h), 2, **k).splitlines() if not x.startswith("#")]

    def test_in_cima_la_qualita_da_cui_partire(self):
        self.assertEqual(self.righe(), [f"a2-v{h}/index.m3u8" for h in (720, 1080, 480, 360)])
        self.assertIn("RESOLUTION=1920x1080", app.abr_master(titolo(), 2))
        # Con la linea gia' misurata dall'app: la piu' alta che ci sta
        for bw, h in ((30000, 1080), (10000, 720), (5200, 720), (3000, 480), (1500, 360), (100, 360)):
            self.assertEqual(self.righe(bw=bw)[0], f"a2-v{h}/index.m3u8", bw)
        self.assertEqual(self.righe(bw=30000, cap=720)[0], "a2-v720/index.m3u8")

    def test_senza_la_linea_non_si_parte_mai_dalla_piu_leggera(self):
        for h, prima in ((2160, 720), (720, 480), (480, 480), (360, 480)):
            self.assertEqual(self.righe(h=h)[0], f"a2-v{prima}/index.m3u8", h)

    def test_con_un_mbit_la_piu_leggera_ci_sta(self):
        """Telefono con poco campo: video e audio insieme devono restare sotto 1 Mbit/s, con margine."""
        righe = app.abr_master(titolo(), 0).splitlines()
        info = righe[righe.index("a0-v360/index.m3u8") - 1]
        self.assertIn("RESOLUTION=640x360", info)
        self.assertLess(int(info.split("BANDWIDTH=")[1].split(",")[0]), 800_000)

    def test_riprende_dal_punto(self):
        self.assertIn("#EXT-X-START:TIME-OFFSET=61.5,PRECISE=YES", app.abr_master(titolo(), 0, at=61.5))
        self.assertNotIn("EXT-X-START", app.abr_master(titolo(), 0))

    def test_pezzi_da_2_secondi_fino_alla_fine(self):
        pl = app.abr_playlist(titolo(dur=10.5))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:VOD", pl)
        self.assertEqual(pl.count("#EXTINF"), 6)
        self.assertIn("#EXTINF:0.500,\ns00005.ts", pl)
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
        p4 = mock.patch.object(app, "abr_lock", asyncio.Lock())      # ogni prova ha il suo giro di asyncio
        p4.start()
        self.addCleanup(p4.stop)

    def tearDown(self):
        for run in list(app.abr_runs):
            app.abr_stop(run)

    def inizio(self, path):
        out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=start_time",
                              "-of", "csv=p=0", str(path)], capture_output=True, text=True).stdout
        return float(out.split()[0])

    def test_salto_e_cambio_di_qualita_restano_sulla_griglia(self):
        tok = app.CURRENT.set(MIO)
        try:
            asyncio.run(app.abr_master_get(7, "abcdefgh-1", 0))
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
            for run in list(app.abr_runs):
                app.abr_stop(run)
            if app.abr_janitor:
                app.abr_janitor.cancel()
                loop.run_until_complete(asyncio.sleep(0))
            app.abr_janitor = None
            loop.close()
        # Stessa griglia (tempi veri del file + lo stesso spostamento del TS)
        self.assertAlmostEqual(tb - ta, 8.0, delta=0.1)

    def test_chi_guarda_puo_dire_fino_a_dove(self):
        for u, top, prima in ((MIO, 0, "v720"), (MIO, 480, "v480"), (OSPITE, 480, "v480")):
            tok = app.CURRENT.set(u)
            try:
                lista = asyncio.run(app.abr_master_get(7, "abcdefgh-1", 0, top=top)).body.decode()
            finally:
                app.CURRENT.reset(tok)
            self.assertEqual("v720" in lista, prima == "v720", (u["id"], top))
            self.assertIn("v360", lista)

    def test_con_la_linea_misurata_la_conversione_parte_con_l_elenco(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "partenza-1", 0, bw=30000, at=11.0)
            finally:
                app.CURRENT.reset(tok)
            run, = app.abr_runs
            self.assertEqual((run["key"], list(run["who"]), run["start"]), ((7, 0, 720), ["partenza"], 5))
            r = await app.abr_get(7, "partenza-1", "a0-v720", "s00005.ts")
            self.assertEqual(app.abr_runs, [run])          # la stessa conversione, non una nuova
            app.abr_janitor.cancel()
            return r.path
        self.assertAlmostEqual(self.inizio(asyncio.run(guarda())) % 10, 1.4, delta=0.1)

    def test_chi_guarda_lo_stesso_punto_usa_la_stessa_conversione(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                for t in ("primo1234-1", "altro1234-1"):
                    await app.abr_master_get(7, t, 0)
            finally:
                app.CURRENT.reset(tok)
            prendi = lambda t, k, v="a0-v720": app.abr_get(7, t + "1234-1", v, f"s{k:05d}.ts")
            chi = lambda: [sorted(t[:5] for t in run["who"]) for run in app.abr_runs]
            # Insieme, anche chiedendo nello stesso istante: una conversione sola, gli stessi pezzi
            a, b = await asyncio.gather(prendi("primo", 2), prendi("altro", 3))
            self.assertEqual((chi(), a.path.parent), ([["altro", "primo"]], b.path.parent))
            insieme, = app.abr_runs
            # Uno salta indietro: l'altro va avanti come prima
            await prendi("primo", 0)
            self.assertEqual((chi(), insieme["proc"].returncode), ([["altro"], ["primo"]], None))
            await prendi("altro", 4)
            self.assertIn(insieme, app.abr_runs)
            # L'altro lo raggiunge: si torna a una sola, e quella di prima si ferma
            await prendi("altro", 1)
            self.assertEqual(chi(), [["altro", "primo"]])
            self.assertNotIn(insieme, app.abr_runs)
            # Qualita' diverse: due conversioni; nessuna senza qualcuno che la usa
            await prendi("primo", 1, "a0-v480")
            self.assertEqual(chi(), [["altro"], ["primo"]])
            # Da solo, un salto: la cartella coi pezzi gia' pronti resta quella
            prima = next(run for run in app.abr_runs if run["key"][2] == 480)
            await prendi("primo", 14, "a0-v480")
            dopo = next(run for run in app.abr_runs if run["key"][2] == 480)
            self.assertEqual((dopo["dir"], dopo["start"], len(app.abr_runs)), (prima["dir"], 14, 2))
            # Lo stesso player riapre il video (un'altra lingua): la conversione di prima si ferma
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "primo1234-2", 1, bw=30000, at=6)
            finally:
                app.CURRENT.reset(tok)
            self.assertEqual([run["key"] for run in app.abr_runs], [(7, 0, 720), (7, 1, 720)])
            app.abr_janitor.cancel()
        asyncio.run(guarda())

    def test_i_pezzi_gia_visti_non_restano_sul_disco(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "primo1234-1", 0)
            finally:
                app.CURRENT.reset(tok)
            prendi = lambda k: app.abr_get(7, "primo1234-1", "a0-v480", f"s{k:05d}.ts")
            for k in range(0, 9):
                await prendi(k)
            run, = app.abr_runs
            pezzi = lambda: sorted(int(f.stem[1:]) for f in run["dir"].glob("s*.ts"))
            await app.abr_tidy(True)                     # occupano poco: restano tutti
            self.assertEqual((run["start"], pezzi()[0]), (0, 0))
            with mock.patch.object(app, "HLS_DISK", 1), mock.patch.object(app, "HLS_BEHIND", 3):
                run["who"]["lontano9"] = (2, time.monotonic())
                await app.abr_tidy(True)                 # un altro e' ancora indietro: gli servono
                self.assertEqual(pezzi()[0], 0)
                run["who"]["lontano9"] = (2, time.monotonic() - app.ABR_IDLE - 1)
                await app.abr_tidy(True)                 # se n'e' andato
            self.assertEqual((list(run["who"]), run["start"], pezzi()[0]), (["primo1234"], 5, 5))
            await prendi(9)
            self.assertEqual(app.abr_runs, [run])        # la conversione va avanti, non riparte
            # Chi torna a un pezzo gia' tolto lo ritrova: si rifa' da li'
            self.assertTrue(Path((await prendi(1)).path).is_file())
            self.assertEqual([x["start"] for x in app.abr_runs], [1])
            app.abr_runs[0]["who"]["primo1234"] = (1, time.monotonic() - app.ABR_IDLE - 1)
            await app.abr_tidy(False)                    # nessuno guarda piu': chiusa
            self.assertEqual(app.abr_runs, [])
            app.abr_janitor.cancel()
        asyncio.run(guarda())

    def test_chi_esce_ferma_la_sua_conversione(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                for t in ("primo1234-1", "altro1234-1"):
                    await app.abr_master_get(7, t, 0)
            finally:
                app.CURRENT.reset(tok)
            prendi = lambda t, k: app.abr_get(7, t + "1234-1", "a0-v480", f"s{k:05d}.ts")
            await asyncio.gather(prendi("primo", 0), prendi("altro", 0))
            run, = app.abr_runs
            await app.hls_left("primo1234")              # l'altro la usa ancora
            self.assertEqual((app.abr_runs, list(run["who"])), ([run], ["altro1234"]))
            for chiede in (prendi("primo", 1), app.abr_run("primo1234-1", self.r, 1, 0, 480)):
                with self.assertRaises(app.HTTPException):       # i pezzi chiesti uscendo non la riaccendono
                    await chiede
            await app.hls_left("altro1234")
            self.assertEqual((app.abr_runs, await run["proc"].wait()), ([], -9))
            app.abr_janitor.cancel()
        asyncio.run(guarda())

    def test_se_nessuno_chiede_niente_la_conversione_aspetta(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "primo1234-1", 0)
            finally:
                app.CURRENT.reset(tok)
            await app.abr_get(7, "primo1234-1", "a0-v480", "s00007.ts")
            run, = app.abr_runs
            app.abr_janitor.cancel()
            run["proc"].kill()
            run["proc"] = mock.Mock(returncode=None)
            # (ultimo pezzo chiesto, da quanti secondi, si mette in pausa): i pezzi pronti sono almeno 8
            for pezzo, fermo, pausa in ((0, 0, False), (0, app.QUIET + 1, True), (0, 0, False), (7, app.QUIET + 1, False)):
                run["who"]["primo1234"] = (pezzo, time.monotonic() - fermo)
                with mock.patch.object(app, "abr_made", lambda r: 7):
                    await app.abr_tidy(False)
                self.assertEqual(run["paused"], pausa, (pezzo, fermo))
        asyncio.run(guarda())

    def test_iphone_e_tv(self):
        """Lo stesso flusso di sempre, a pezzi: aspetta se nessuno lo chiede, e si ferma quando si esce."""
        def flusso(*_):
            p = subprocess.Popen(["ffmpeg", "-v", "error", "-stream_loop", "-1", "-i", self.src, "-c", "copy", "-movflags",
                                  "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], stdout=subprocess.PIPE)
            self.addCleanup(p.kill)              # (senza fine: quando si esce sta ancora convertendo)
            return app.StreamingResponse(iter(lambda: p.stdout.read(65536), b""))

        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                elenco = await app.hls_serve(7, "primo1234-1", "index.m3u8")
                self.assertIn("s00001.m4s", elenco.body.decode())        # gia' due pezzi
                s, = app.hls_sessions.values()
                for chiesto in (0, 5):                   # il passo lo da' chi guarda
                    await app.hls_serve(7, "primo1234-1", f"s{chiesto:05d}.m4s")
                    for _ in range(3):
                        await asyncio.sleep(0.6)
                    pronti = len(list(s["dir"].glob("s*.m4s")))
                    self.assertTrue(app.HLS_AHEAD < pronti - chiesto < app.HLS_AHEAD + 4, (chiesto, pronti))
                await app.hls_left("altro1234")
                self.assertEqual(list(app.hls_sessions), [(7, "primo1234-1")])
                await app.hls_left("primo1234")
                self.assertEqual((app.hls_sessions, await s["proc"].wait()), ({}, -9))
            finally:
                app.CURRENT.reset(tok)
                app.hls_janitor.cancel()
        with mock.patch.object(app, "transcode", flusso), mock.patch.object(app, "hls_janitor", None):
            asyncio.run(guarda())

    def test_iphone_col_pc_lento(self):
        """Il secondo pezzo tarda: dopo un po' si parte col primo."""
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "index.m3u8").write_text("#EXTM3U\n#EXTINF:4,\ns00000.m4s\n")
            s = {"dir": Path(d), "seen": 0, "last": 0, "proc": mock.Mock(returncode=None)}
            t = time.monotonic()
            with mock.patch.dict(app.hls_sessions, {(7, "primo1234-1"): s}):
                elenco = asyncio.run(app.hls_serve(7, "primo1234-1", "index.m3u8"))
            self.assertIn("s00000.m4s", elenco.body.decode())
            self.assertGreater(time.monotonic() - t, 1)

    def test_ospite_oltre_il_tetto_rifiutato(self):
        tok = app.CURRENT.set(OSPITE)
        try:
            with mock.patch.dict(app.config, {"guest_quality": "720"}):
                m = asyncio.run(app.abr_master_get(7, "ospite12-1", 0)).body.decode()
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
