"""Qualita' adattiva online: elenco HLS a piu' qualita', pezzi convertiti a richiesta
su una griglia fissa (Francesco 09/12). Avvio (da server/): python -m unittest tests.test_qualita_adattiva"""
import asyncio
import json
import os
import re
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
            "duration": dur, "vcodec": "h264", "size": 0, "hdr": "", "tracks": None, "kind": "movie", "credits_s": None}


class Elenchi(unittest.TestCase):
    def setUp(self):
        p = pc()
        p.start()
        self.addCleanup(p.stop)

    FINO_A = {1080: [(1080, 8000), (1080, 4500), (1080, 2800), (720, 1500), (480, 800), (360, 500)],
              720: [(720, 4000), (720, 1500), (480, 800), (360, 500)],
              480: [(480, 1500), (480, 800), (360, 500)]}

    def test_qualita_fino_a_quella_del_file(self):
        """La misura del file ha tutti i suoi gradini; di quelle sotto basta il piu' leggero."""
        for h, top in ((2160, 1080), (1080, 1080), (720, 720), (480, 480), (360, 480)):
            self.assertEqual(app.abr_rungs(titolo(h=h)), self.FINO_A[top], h)

    def test_tetto_per_gli_amici(self):
        self.assertEqual(app.abr_rungs(titolo(h=2160), cap=720), self.FINO_A[720])

    def test_un_pc_lento_non_offre_quello_che_non_regge(self):
        hdr = dict(titolo(h=2160), pix="yuv420p10le", hdr="HDR10")
        self.assertEqual(app.abr_rungs(hdr), self.FINO_A[1080])
        with pc(8):
            self.assertEqual(app.abr_rungs(titolo(h=2160)), self.FINO_A[1080])
            self.assertEqual(app.abr_rungs(hdr), self.FINO_A[720])
        with pc(4):
            self.assertEqual(app.abr_rungs(titolo(h=2160)), self.FINO_A[720])

    def righe(self, h=1080, **k):
        return [x for x in app.abr_master(titolo(h=h), 2, **k).splitlines() if not x.startswith("#")]

    def test_in_cima_la_qualita_da_cui_partire(self):
        self.assertEqual(self.righe(), [f"a2-v{x}/index.m3u8" for x in ("1080-2800", "1080-8000", "1080-4500",
                                                                        "720-1500", "480-800", "360-500")])
        self.assertIn("RESOLUTION=1920x1080", app.abr_master(titolo(), 2))
        # Con la linea gia' misurata dall'app: la piu' alta che ci sta
        for bw, x in ((30000, "1080-8000"), (10000, "1080-4500"), (4000, "1080-2800"), (3000, "720-1500"),
                      (1500, "480-800"), (900, "360-500"), (100, "360-500")):
            self.assertEqual(self.righe(bw=bw)[0], f"a2-v{x}/index.m3u8", bw)
        self.assertEqual(self.righe(bw=30000, cap=720)[0], "a2-v720-4000/index.m3u8")

    def test_senza_la_linea_non_si_parte_mai_dalla_piu_leggera(self):
        for h, prima in ((2160, "1080-2800"), (720, "720-1500"), (480, "480-800"), (360, "480-800")):
            self.assertEqual(self.righe(h=h)[0], f"a2-v{prima}/index.m3u8", h)

    def test_con_poco_campo_la_piu_leggera_ci_sta(self):
        """Video e audio insieme devono stare in 0,7 Mbit/s."""
        righe = app.abr_master(titolo(), 0).splitlines()
        info = righe[righe.index("a0-v360-500/index.m3u8") - 1]
        self.assertIn("RESOLUTION=640x360", info)
        self.assertLess(int(info.split("BANDWIDTH=")[1].split(",")[0]), 700_000)

    def test_riprende_dal_punto(self):
        self.assertIn("#EXT-X-START:TIME-OFFSET=61.5,PRECISE=YES", app.abr_master(titolo(), 0, at=61.5))
        self.assertNotIn("EXT-X-START", app.abr_master(titolo(), 0))

    def test_pezzi_da_2_secondi_fino_alla_fine(self):
        pl = app.abr_playlist(titolo(dur=10.5))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:VOD", pl)
        self.assertEqual(pl.count("#EXTINF"), 6)
        self.assertIn("#EXTINF:0.500,\ns00005.ts", pl)
        self.assertTrue(pl.rstrip().endswith("#EXT-X-ENDLIST"))


REGOLA = Path(app.__file__).parent / "web/player/qualita.js"
ANDROID = Path(app.__file__).parent.parent / "app/android/comune/java/it/bunkerplex/tv/Qualita.kt"
# La regola dell'app web (web/player/qualita.js, da ahead a pieceLate) con un video, una linea e un PC finti: scrive
# le qualita' chieste, un pezzo dopo l'altro, e quante volte il video si e' fermato.
# linea, kbit/s; peso, kbit/s del film a 1080p; primo e pezzo, i millisecondi che il PC ci mette per il primo pezzo
# di una conversione e per ognuno degli altri, a 1080p. (linea e pezzo: anche un elenco, e poi resta l'ultimo)
# nota, la linea che si sapeva e quella che resta per il prossimo video (Mbit/s)
FINTO = """
const testo = require('fs').readFileSync(process.argv[1], 'utf8'), c = JSON.parse(process.argv[2]);
const h = { levels: c.qualita.slice().sort((a, b) => a.height - b.height || a.bitrate - b.bitrate) };       // come hls.js
h.loadLevel = h.levels.findIndex((x) => x.nome === c.qualita[0].nome);
const di = (x, sn) => [].concat(x)[Math.min(sn, [].concat(x).length - 1)];
let ora = 0, scorta = 0, fermo = 0, prima = -1, pronto = 0, nota = c.nota;
const st = { hls: h, load: { bits: (c.misura || di(c.linea, 0)) * 300, ms: 300, net: 300, own: 0, sec: 0, pc: 0, made: 0 } }, chiesti = [];
const pieceIn = new Function('st', 'v', 'loadedTo', 'lineNow', 'lineIs',
  testo.slice(testo.indexOf('  function ahead()'), testo.indexOf('  function dropHls()')) + '; return pieceIn;')(
  st, { currentTime: 0 }, () => scorta, () => nota, (bw) => { nota = bw; });
for (let sn = 0; sn < 45; sn++) {
  const i = h.loadLevel, q = h.levels[i], bits = Math.min(q.bitrate, c.peso * Math.pow(q.height / 1080, 1.6) * 1000) * 2;
  pronto = i === prima ? pronto + di(c.pezzo, sn) * Math.pow(q.height / 1080, 0.7) : ora + c.primo;
  const first = Math.max(ora + 100, pronto), end = first + bits / di(c.linea, sn);
  if (sn && end - ora > scorta * 1000) fermo++;
  scorta = Math.max(0, scorta - (end - ora) / 1000) + 2;
  pieceIn(h, { sn, level: i, duration: 2, stats: { loaded: bits / 8, loading: { start: ora, first, end } } });
  ora = end;
  prima = i;
  chiesti.push(q.nome);
}
console.log(JSON.stringify({ chiesti, fermo, nota }));
"""

# Un pezzo a meta' strada: arriva, i kbit di ogni secondo; scorta, i secondi di video gia' arrivati quando comincia.
# Risponde dopo quanti secondi lo si lascia (0: mai) e la qualita' chiesta al suo posto
A_META = """
const testo = require('fs').readFileSync(process.argv[1], 'utf8'), c = JSON.parse(process.argv[2]);
let ora = 0, lasciato = 0;
const h = { levels: [500, 800, 1500, 2800, 4500].map((kb, i) => ({ height: [360, 480, 720, 1080, 1080][i], bitrate: (kb + 192) * 1000 })),
  loadLevel: 4, stopLoad() { lasciato = ora / 1000; }, startLoad() {} };
const s = { loading: { start: 0, first: 1, end: 0 }, loaded: 0, total: c.peso * 125 }, v = { currentTime: 0, paused: false };
const pieceLate = new Function('st', 'v', 'loadedTo', 'performance',
  testo.slice(testo.indexOf('  function ahead()'), testo.indexOf('  function dropHls()')) + '; return pieceLate;')(
  { hls: h, piece: { stats: s }, load: { own: 0, sec: 0, pc: 0, made: 0 } }, v, () => c.scorta, { now: () => ora });
for (const kbit of c.arriva) {
  ora += 1000; v.currentTime += 1; s.loaded += kbit * 125;
  if (s.loaded >= s.total) break;
  pieceLate();
  if (lasciato) break;
}
console.log(JSON.stringify([lasciato, h.levels[h.loadLevel].height]));
"""


@unittest.skipUnless(shutil.which("node"), "serve node")
class SceltaDelLettore(unittest.TestCase):
    def guarda(self, linea, misura=0, peso=1900, primo=1500, pezzo=300, fermi=0, nota=0):
        """Le qualita' nell'ordine in cui sono arrivate, una volta per conversione."""
        with pc():
            righe = app.abr_master(titolo(h=2160), 0, bw=misura or (linea[0] if isinstance(linea, list) else linea)).splitlines()
        qualita = [{"nome": x.split("/")[0].split("-", 1)[1], "bitrate": int(righe[i].split("BANDWIDTH=")[1].split(",")[0]),
                    "height": int(righe[i].split("RESOLUTION=")[1].split(",")[0].split("x")[1])}
                   for i, x in enumerate(righe[1:]) if not x.startswith("#")]
        caso = {"qualita": qualita, "linea": linea, "misura": misura, "peso": peso, "primo": primo, "pezzo": pezzo, "nota": nota}
        r = subprocess.run(["node", "-e", FINTO, str(REGOLA), json.dumps(caso)],
                           capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = json.loads(r.stdout)
        self.assertLessEqual(r["fermo"], fermi, r)
        self.nota = r["nota"]
        return [x for i, x in enumerate(r["chiesti"]) if not i or x != r["chiesti"][i - 1]]

    def test_un_film_normale_a_1080p_con_4_mbit(self):
        self.assertEqual(self.guarda(4000), ["v1080-2800"])

    def test_misurata_male_la_linea_si_corregge_in_un_cambio(self):
        self.assertEqual(self.guarda(6000, misura=1100), ["v480-800", "v1080-2800"])

    def test_la_linea_la_dice_il_video_anche_per_il_prossimo(self):
        for nota in 1.1, 4, 0:                           # misurata male, bene, mai
            self.guarda(4000, misura=1100, nota=nota)
            self.assertAlmostEqual(self.nota, 4, delta=0.3)
        self.guarda([8000] * 8 + [900], nota=8)
        self.assertAlmostEqual(self.nota, 0.9, delta=0.1)
        self.guarda(60000, nota=60)                      # i pezzi arrivano in un attimo: si sa solo che va veloce
        self.assertEqual(self.nota, 60)

    def lascia(self, scorta, *arriva, peso=9000):
        r = subprocess.run(["node", "-e", A_META, str(REGOLA),
                            json.dumps({"scorta": scorta, "arriva": arriva, "peso": peso})], capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_la_linea_crolla_a_meta_di_un_pezzo(self):
        crolla = [4500] + [650] * 12
        self.assertEqual(self.lascia(4, *crolla), [2, 360])          # subito, e non quando la scorta e' finita
        self.assertEqual(self.lascia(12, *crolla), [0, 1080])        # scorta ne ha: il pezzo arriva
        self.assertEqual(self.lascia(5, 4500, 0, 0, 0), [2, 360])    # non arriva piu' niente
        self.assertEqual(self.lascia(5, 3000, 2900, 2900, 2900), [0, 1080])      # lenta ma ci sta

    def test_il_pc_che_parte_tardi_non_e_una_linea_lenta(self):
        self.assertEqual(self.guarda(8000, primo=1900, peso=3000), ["v1080-4500"])

    def test_il_pc_che_non_ce_la_fa_scende_di_misura(self):
        self.assertEqual(self.guarda(30000, pezzo=2400, fermi=2), ["v1080-8000", "v720-1500"])

    def test_il_pc_che_rallenta_a_meta_film_non_fa_avanti_e_indietro(self):
        """Per esempio perche' parte un'altra conversione."""
        self.assertEqual(self.guarda(30000, pezzo=[300] * 15 + [3000]), ["v1080-8000", "v720-1500", "v480-800"])

    def test_la_linea_che_cala_non_ferma_il_video(self):
        giro = self.guarda([8000] * 8 + [900])
        self.assertEqual((giro[0], giro[-1]), ("v1080-4500", "v480-800"))
        self.assertLess(len(giro), 5)


@unittest.skipUnless(ANDROID.is_file(), "serve il codice dell'app")
class StessaRegolaSuAndroid(unittest.TestCase):
    """La regola e' scritta due volte, nel browser e nell'app: un numero cambiato in una va cambiato anche nell'altra."""

    def numeri(self, path, *funzioni):
        testo = path.read_text(encoding="utf-8")
        corpi = (re.search(r"\n( *)[\w ]*\bfun(?:ction)? " + f + r"\(.*?\n\1\}", testo, re.S).group() for f in funzioni)
        senza_note = re.sub(r"//.*", "", "\n".join(corpi))
        return {float(x) for x in re.findall(r"(?<![\w.])\d+(?:\.\d+)?", senza_note)} - {0, 1, 8, 1000}

    def test_stessi_numeri(self):
        for web, android in {"takes": ["takes"], "best": ["best"], "pieceIn": ["pieceIn"], "lineIn": ["line"],
                             "pieceLate": ["pieceLate", "shouldCancelChunkLoad"]}.items():
            with self.subTest(web):
                self.assertEqual(self.numeri(REGOLA, web), self.numeri(ANDROID, *android))

    def test_stesso_stereo(self):
        """Dal 5.1 e dal 7.1 allo stereo l'app pesa i canali come la conversione del server."""
        testo = (ANDROID.parent / "InStereo.kt").read_text(encoding="utf-8")
        davanti, centro, bassi = (re.search(n + r" = if \(voci\) [\d.]+f else ([\d.]+)f", testo)[1] for n in ("front", "centre", "bass"))
        dietro = dict(zip((6, 8), re.search(r"surround = if \(voci\) [\d.]+f else if \(ch == 6\) ([\d.]+)f else ([\d.]+)f", testo).groups()))
        for canali, layout in (6, "5.1"), (8, "7.1"):
            sinistra = app.stereo_args({"channels": canali, "layout": layout})[1].split("|")[1]
            self.assertEqual(re.findall(r"([\d.]+)\*c", sinistra), [davanti, centro, bassi] + [dietro[canali]] * (canali // 2 - 2))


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
        app.abr_left.clear()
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
            ta = self.inizio(loop.run_until_complete(prendi("a0-v720-1500", "s00001.ts")).path)
            b = loop.run_until_complete(prendi("a0-v480-800", "s00005.ts"))     # salto + qualita' piu' bassa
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
            self.assertEqual((run["key"], list(run["who"]), run["start"]), ((7, 0, 720, 4000), ["partenza"], 5))
            r = await app.abr_get(7, "partenza-1", "a0-v720-4000", "s00005.ts")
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
            prendi = lambda t, k, v="a0-v720-4000": app.abr_get(7, t + "1234-1", v, f"s{k:05d}.ts")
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
            await prendi("primo", 1, "a0-v480-800")
            self.assertEqual(chi(), [["altro"], ["primo"]])
            # Da solo, un salto: la cartella coi pezzi gia' pronti resta quella
            prima = next(run for run in app.abr_runs if run["key"][2] == 480)
            await prendi("primo", 14, "a0-v480-800")
            dopo = next(run for run in app.abr_runs if run["key"][2] == 480)
            self.assertEqual((dopo["dir"], dopo["start"], len(app.abr_runs)), (prima["dir"], 14, 2))
            # Lo stesso player riapre il video (un'altra lingua): la conversione di prima si ferma
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "primo1234-2", 1, bw=30000, at=6)
            finally:
                app.CURRENT.reset(tok)
            self.assertEqual([run["key"] for run in app.abr_runs], [(7, 0, 720, 4000), (7, 1, 720, 4000)])
            app.abr_janitor.cancel()
        asyncio.run(guarda())

    def test_la_puntata_dopo_e_gia_pronta(self):
        """Ai titoli di coda il PC prepara l'inizio di quella dopo: chi la apre parte da li', alla stessa qualita'."""
        self.r["credits_s"], dopo = 10, dict(self.r, id=8)

        async def apri(chi, item, **k):
            tok = app.CURRENT.set(MIO)
            try:
                lista = (await app.abr_master_get(item, chi, 0, **k)).body.decode()
            finally:
                app.CURRENT.reset(tok)
            return next(x for x in lista.splitlines() if not x.startswith("#"))

        async def guarda():
            await apri("primo1234-1", 7)
            prendi = lambda k: app.abr_get(7, "primo1234-1", "a0-v720-1500", f"s{k:05d}.ts")
            await prendi(4)
            self.assertNotIn("next", app.abr_tokens["primo1234-1"])
            for k in (5, 6):
                await prendi(k)
                await app.abr_tokens["primo1234-1"]["next"]
            prima, pronta = app.abr_runs
            self.assertEqual((pronta["key"], pronta["start"], list(pronta["who"])), ((8, 0, 720, 1500), 0, ["next"]))
            with mock.patch.object(app, "abr_made", lambda r: 8):
                await app.abr_tidy(False)                # ancora non la guarda nessuno: bastano i primi pezzi
            self.assertTrue(pronta["paused"])
            await app.hls_left("primo1234")
            # Con questa linea si partirebbe da 480p: ma 720p andava bene fino a un attimo fa, e pesa meno del suo tetto
            self.assertGreater(pronta["weight"], 1000)
            pronta["weight"] = 1500
            self.assertEqual(app.abr_first(app.abr_rungs(dopo), 1800), (480, 800))
            self.assertEqual(await apri("dopo12345-1", 8, bw=1800), "a0-v720-1500/index.m3u8")
            await app.abr_get(8, "dopo12345-1", "a0-v720-1500", "s00000.ts")
            self.assertEqual((app.abr_runs, list(pronta["who"]), pronta["paused"]), ([pronta], ["dopo12345"], False))
            # La linea e' cambiata: non ci sta piu'
            pronta["weight"] = 1700
            self.assertEqual(await apri("altro1234-1", 8, bw=1800), "a0-v480-800/index.m3u8")
            app.abr_janitor.cancel()
        with mock.patch.object(app, "next_video", lambda r: dopo if r["id"] == 7 else None), \
                mock.patch.object(app, "get_item", lambda con, i: dopo if i == 8 else self.r):
            asyncio.run(guarda())

    def test_la_pagina_di_un_titolo_prepara_solo_l_inizio(self):
        """L'app chiede l'elenco e il primo pezzo mentre si legge la pagina: il PC ne fa pochi altri, e nel registro
        non c'e' niente. Dal secondo pezzo si guarda davvero."""
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                with mock.patch.object(app, "video_problem") as riga:
                    await app.abr_master_get(7, "pagina123-1", 0, bw=30000, at=4.1, ready=1)
                    riga.assert_not_called()
                    await app.abr_master_get(7, "altro1234-1", 0)
                    riga.assert_called_once()
            finally:
                app.CURRENT.reset(tok)
            run, = app.abr_runs
            app.abr_janitor.cancel()
            run["proc"].kill()
            run["proc"] = mock.Mock(returncode=None)
            for pezzo, pausa in ((2, True), (2, True), (3, False), (4, False)):
                with mock.patch.object(app, "abr_gives", lambda r, k: True), mock.patch.object(app, "abr_made", lambda r: 12):
                    await app.abr_run("pagina123-1", self.r, pezzo, 0, 720, 4000)
                    await app.abr_tidy(False)
                self.assertEqual(run["paused"], pausa, pezzo)
        asyncio.run(guarda())

    def test_la_puntata_dopo_nella_stessa_lingua(self):
        def tracce(*lingue):
            return json.dumps({"audio": [{"lang": x, "codec": "aac", "channels": 2, "title": ""} for x in lingue], "subs": []})

        async def prepara(audio, ora, poi):
            app.abr_runs.clear()
            avviata = []
            run = {"key": (7, audio, 720, 1500), "dir": Path(self.tmp), "who": {}}
            with mock.patch.object(app, "next_video", lambda r: dict(self.r, id=8, tracks=tracce(*poi))), \
                    mock.patch.object(app, "abr_start", mock.AsyncMock(side_effect=lambda key, *_: avviata.append(key) or {"who": {}})):
                await app.abr_next(dict(self.r, tracks=tracce(*ora)), run)
            return avviata[0][1]
        self.assertEqual(asyncio.run(prepara(1, ("ita", "eng"), ("ita", "eng"))), 1)
        self.assertEqual(asyncio.run(prepara(0, ("ita", "eng"), ("eng", "ita"))), 1)      # l'ordine cambia: l'italiano
        self.assertEqual(asyncio.run(prepara(1, ("ita", "eng"), ("ita",))), 0)

    def test_un_pezzo_che_non_arrivera_non_si_aspetta(self):
        """La conversione finisce mentre lo si chiede, e quel pezzo, dopo l'ultimo fotogramma, non l'ha fatto."""
        run = {"key": (7, 0, 480, 800), "who": {}, "proc": mock.Mock(returncode=0), "errors": None, "dir": Path(self.tmp) / "vuota",
               "start": 0, "paused": False}
        app.abr_runs.append(run)

        async def guarda():
            await app.abr_token(7, "abcdefgh-1", MIO)
            await asyncio.wait_for(app.abr_get(7, "abcdefgh-1", "a0-v480-800", "s00015.ts"), 5)
        with mock.patch.object(app, "abr_run", mock.AsyncMock(return_value=run)), mock.patch.object(app, "video_problem"), \
                mock.patch.object(app.registro, "stderr_tail"), self.assertRaises(app.HTTPException) as no:
            asyncio.run(guarda())
        self.assertEqual(no.exception.status_code, 502)          # il lettore lo richiede, e la conversione riparte da li'

    def test_chi_lascia_un_pezzo_dopo_averlo_aspettato_tanto_resta_scritto(self):
        """Il lettore si stanca, riapre a un'altra qualita' e la conversione si chiude: nel registro non restava niente."""
        for tanto, righe in ((0, 1), (60, 0)):
            run = {"key": (7, 0, 480, 800), "who": {}, "proc": mock.Mock(returncode=None), "errors": None, "dir": Path(self.tmp) / "vuota",
                   "start": 0, "paused": False}
            app.abr_runs.append(run)

            async def guarda():
                await app.abr_token(7, "abcdefgh-1", MIO)
                pezzo = asyncio.create_task(app.abr_get(7, "abcdefgh-1", "a0-v480-800", "s00015.ts"))
                await asyncio.sleep(0.7)
                app.abr_runs.remove(run)
                await pezzo
            with mock.patch.object(app, "abr_run", mock.AsyncMock(return_value=run)), mock.patch.object(app, "video_problem") as riga, \
                    mock.patch.object(app.registro, "stderr_tail"), mock.patch.object(app, "SLOW_START", tanto), self.assertRaises(app.HTTPException):
                asyncio.run(guarda())
            self.assertEqual(riga.call_count, righe)

    def test_i_pezzi_finiscono_con_le_immagini(self):
        """Coi sottotitoli (o un'altra lingua) oltre la fine, l'elenco prometteva pezzi vuoti e il lettore restava fermo."""
        srt, lungo = Path(self.tmp) / "fine.srt", os.path.join(self.tmp, "lungo.mkv")
        srt.write_text("1\n00:00:29,000 --> 00:00:33,000\nfine\n")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", self.src, "-i", str(srt), "-map", "0", "-map", "1", "-c", "copy",
                        lungo], check=True)
        self.assertEqual(app.abr_playlist(app.probe(lungo)).count(".ts"), app.abr_playlist(self.r).count(".ts"))
        for stream, fine in (({"tags": {"DURATION": "00:01:30.500000000"}}, 90.5), ({"tags": {"DURATION-eng": "00:01:30.5"}}, 90.5),
                             ({"start_time": "0.5", "duration": "90"}, 90.5), ({}, 95), ({"tags": {"DURATION": "boh"}}, 95),
                             ({"tags": {"DURATION": "00:01:36"}}, 95),
                             ({"tags": {"DURATION": "00:00:40"}}, 95)):       # rimasta da un file di prima: non ci si fida
            self.assertEqual(app.picture_ends(stream, 95), fine, stream)

    def audio_a_pezzi(self, film, k, ultimo):
        """I tempi dell'audio in ogni pezzo della conversione che parte dal pezzo k."""
        r, d = dict(self.r, path=film, **app.probe(film)), Path(tempfile.mkdtemp(dir=self.tmp))
        subprocess.run(app.abr_cmd(r, d, k, 360, 500, 0), check=True)
        for n in range(k, ultimo + 1):
            out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "packet=pts_time",
                                  "-of", "csv=p=0", str(d / f"s{n:05d}.ts")], capture_output=True, text=True).stdout
            yield n, [float(x.split(",")[0]) - 1.4 for x in out.split()]           # (il TS parte da 1,4 secondi)

    def test_dove_l_audio_manca_c_e_silenzio(self):
        """Un audio che comincia dopo le immagini o finisce prima: il lettore restava fermo li' ad aspettarlo."""
        corto = os.path.join(self.tmp, "corto.mkv")          # l'audio c'e' solo da 5 a 20 secondi
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", self.src, "-itsoffset", "5", "-t", "15", "-i", self.src,
                        "-map", "0:v", "-map", "1:a", "-c", "copy", corto], check=True)
        for k in (0, 12):                                    # dall'inizio, e da un punto dopo la fine dell'audio
            for n, times in self.audio_a_pezzi(corto, k, 14):
                self.assertTrue(times, f"pezzo {n} senza audio, dalla conversione che parte dal {k}")
                self.assertAlmostEqual(times[0], n * 2, delta=0.1)
                self.assertAlmostEqual(times[-1], n * 2 + 2, delta=0.1)

    def test_l_audio_che_cambia_a_meta_resta_al_suo_posto(self):
        """Nelle registrazioni dalla TV passa da stereo a 5.1, e ffmpeg rifa' i filtri da capo: se contassero il tempo
        dal loro inizio, li' finirebbe tutto il silenzio dall'inizio del film."""
        misto, raw = os.path.join(self.tmp, "misto.mkv"), b""
        for canali, secondi in ((2, 34), (6, 8)):
            raw += subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=sample_rate=48000:duration={secondi}",
                                   "-ac", str(canali), "-c:a", "ac3", "-f", "ac3", "-"], capture_output=True, check=True).stdout
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-stream_loop", "1", "-i", self.src, "-f", "ac3", "-i", "-", "-map", "0:v",
                        "-map", "1:a", "-c", "copy", "-t", "40", misto], input=raw, check=True)
        for n, times in self.audio_a_pezzi(misto, 0, 19):
            self.assertAlmostEqual(len(times), 94, delta=3)          # 2 secondi di AAC
            self.assertAlmostEqual(times[0], n * 2, delta=0.1)

    def test_i_pezzi_gia_visti_non_restano_sul_disco(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "primo1234-1", 0)
            finally:
                app.CURRENT.reset(tok)
            prendi = lambda k: app.abr_get(7, "primo1234-1", "a0-v480-800", f"s{k:05d}.ts")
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
            prendi = lambda t, k: app.abr_get(7, t + "1234-1", "a0-v480-800", f"s{k:05d}.ts")
            await asyncio.gather(prendi("primo", 0), prendi("altro", 0))
            run, = app.abr_runs
            await app.hls_left("primo1234")              # l'altro la usa ancora
            self.assertEqual((app.abr_runs, list(run["who"])), ([run], ["altro1234"]))
            tok = app.CURRENT.set(MIO)
            try:
                for chiede in (prendi("primo", 1), app.abr_run("primo1234-1", self.r, 1, 0, 480, 800)):
                    with self.assertRaises(app.HTTPException):   # i pezzi chiesti uscendo non la riaccendono
                        await chiede
                await app.hls_left("altro1234")
                self.assertEqual((app.abr_runs, await run["proc"].wait()), ([], -9))
                with self.assertRaises(app.HTTPException):       # nemmeno l'elenco, se arriva dopo l'uscita
                    await app.abr_master_get(7, "altro1234-2", 0, bw=30000, at=4.1)
            finally:
                app.CURRENT.reset(tok)
            self.assertEqual(app.abr_runs, [])
            app.abr_janitor.cancel()
        asyncio.run(guarda())

    def test_il_server_si_riavvia_durante_una_pausa(self):
        """Al Play il player chiede il pezzo dopo: il server appena acceso non lo conosce, ma sa chi e' entrato."""
        async def riprende(chi):
            tok = app.CURRENT.set(chi)
            try:
                return await app.abr_get(7, "primo1234-1", "a0-v480-800", "s00003.ts")
            finally:
                app.CURRENT.reset(tok)
        with self.assertRaises(app.HTTPException):
            asyncio.run(riprende(None))
        with mock.patch.object(app, "abr_janitor", mock.Mock()):
            self.assertTrue(Path(asyncio.run(riprende(MIO)).path).is_file())

    def test_quelle_preparate_e_mai_guardate_non_si_accumulano(self):
        """Telefoni spenti sulla pagina di un titolo: nessuno dice che se ne va. Ne restano ABR_READY; chi guarda resta."""
        async def guarda():
            nomi = ["guarda123", "pagina001", "pagina002", "pagina003"]
            tok = app.CURRENT.set(MIO)
            try:
                for n in nomi:
                    await app.abr_master_get(7, n + "-1", 0)
            finally:
                app.CURRENT.reset(tok)
            chiede = lambda n, k, h, kb: app.abr_run(n + "-1", self.r, k, 0, h, kb)
            await chiede("guarda123", 0, 720, 4000)
            await chiede("guarda123", 1, 720, 4000)
            with mock.patch.object(app, "ABR_READY", 2):
                for n, (h, kb) in zip(nomi[1:], ((720, 1500), (480, 800), (360, 500))):
                    await chiede(n, 0, h, kb)
            self.assertEqual([list(run["who"]) for run in app.abr_runs], [["guarda123"], ["pagina002"], ["pagina003"]])
            app.abr_janitor.cancel()
        asyncio.run(guarda())

    def test_se_nessuno_chiede_niente_la_conversione_aspetta(self):
        async def guarda():
            tok = app.CURRENT.set(MIO)
            try:
                await app.abr_master_get(7, "primo1234-1", 0)
            finally:
                app.CURRENT.reset(tok)
            await app.abr_get(7, "primo1234-1", "a0-v480-800", "s00007.ts")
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
                elenco = await app.hls(7, "primo1234-1", "index.m3u8")
                self.assertIn("s00001.m4s", elenco.body.decode())        # gia' due pezzi
                s, = app.hls_sessions.values()
                for chiesto in (0, 5):                   # il passo lo da' chi guarda
                    await app.hls(7, "primo1234-1", f"s{chiesto:05d}.m4s")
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
        with mock.patch.object(app, "run_transcode", flusso), mock.patch.object(app, "hls_janitor", None):
            asyncio.run(guarda())

    def test_iphone_stereo_come_ogni_browser_e_tv_5_1(self):
        """L'audio lo dice chi chiede, come per l'MP4."""
        avuti = []

        def flusso(*chiesto):
            avuti.append(chiesto)
            raise app.HTTPException(502)

        with mock.patch.object(app, "run_transcode", flusso), mock.patch.object(app, "hls_janitor", mock.Mock()):
            tok = app.CURRENT.set(MIO)
            try:
                for altro in ({}, {"aout": "aac"}):
                    with self.assertRaises(app.HTTPException):
                        asyncio.run(app.hls(7, "primo1234-1", "index.m3u8", start=30, vcopy=1, audio=1, height=0, **altro))
            finally:
                app.CURRENT.reset(tok)
        self.assertEqual(avuti, [(7, 30, 1, 1, 0, ""), (7, 30, 1, 1, 0, "aac")])

    def test_iphone_col_pc_lento(self):
        """Il secondo pezzo tarda: dopo un po' si parte col primo."""
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "index.m3u8").write_text("#EXTM3U\n#EXTINF:4,\ns00000.m4s\n")
            s = {"dir": Path(d), "seen": 0, "last": 0, "proc": mock.Mock(returncode=None)}
            t = time.monotonic()
            with mock.patch.dict(app.hls_sessions, {(7, "primo1234-1"): s}):
                elenco = asyncio.run(app.hls(7, "primo1234-1", "index.m3u8"))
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
                    loop.run_until_complete(app.abr_get(7, "ospite12-1", "a0-v1080-2800", "s00000.ts"))
        finally:
            loop.close()


if __name__ == "__main__":
    unittest.main()
