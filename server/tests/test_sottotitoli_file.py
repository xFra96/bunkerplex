"""I sottotitoli dentro un MKV: presi dal suo indice, o leggendo il film se l'indice non basta.
Avvio (da server/): python -m unittest discover tests"""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from fastapi import HTTPException  # noqa: E402
from tests.tutto import app  # noqa: E402
import mkv  # noqa: E402
import sottotitoli  # noqa: E402
import streaming  # noqa: E402
import trasmetti  # noqa: E402

ASS = """[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, \
StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


@unittest.skipUnless(shutil.which("ffmpeg"), "serve ffmpeg")
class NelFile(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        d = cls.folder = Path(tempfile.mkdtemp())
        with open(d / "ita.srt", "w") as f, open(d / "eng.ass", "w") as g:
            g.write(ASS)
            for n in range(140):             # una battuta ogni 5 secondi
                m, s = divmod(3 + n * 5, 60)
                f.write(f"{n + 1}\n00:{m:02d}:{s:02d},250 --> 00:{m:02d}:{s + 1:02d},900\n<i>Battuta</i> {n}\n\n")
                g.write(f"Dialogue: 0,0:{m:02d}:{s:02d}.50,0:{m:02d}:{s + 1:02d}.90,Default,,0,0,0,,Line {n}\\Nsecond\n")
        cls.film = d / "film.mkv"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x120:rate=2:duration=705",
                        "-i", d / "ita.srt", "-i", d / "eng.ass", "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264",
                        "-preset", "ultrafast", "-g", "8", "-c:s:0", "srt", "-c:s:1", "ass",
                        "-metadata:s:s:0", "language=ita", "-metadata:s:s:1", "language=eng", cls.film], check=True)
        # Lo stesso film, ma con l'indice illeggibile
        cls.senza = d / "senza.mkv"
        data = cls.film.read_bytes()
        at = data.rindex(mkv.CUES.to_bytes(4, "big"))
        cls.senza.write_bytes(data[:at] + b"\x1c\x53\xbb\x6c" + data[at + 4:])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.folder, ignore_errors=True)

    def row(self, item_id, path):
        self.addCleanup(app.esub_jobs.pop, item_id, None)
        self.addCleanup(shutil.rmtree, app.esub_dir(item_id), True)
        return dict(app.probe(str(path)), id=item_id, path=str(path))

    def wait(self, item_id):
        for _ in range(200):
            if "in corso" not in app.esub_jobs.get(item_id, {}).values():
                return
            time.sleep(0.05)
        self.fail("non finisce")

    def lines(self, vtt):
        """[(secondo, testo)] di ogni battuta."""
        return [(app.ts_sec(*app.TS.findall(b)[0]), b.split("\n", 1)[1].strip()) for b in vtt.split("\n\n") if "-->" in b]

    def test_dall_indice_come_dal_film(self):
        r = self.row(41, self.film)
        tracks = app.sub_streams(r)
        self.assertEqual([(t["kind"], t["lang"]) for t in tracks], [("text", "ita"), ("text", "eng")])
        got = app.esub_make(r, tracks)
        with mock.patch.object(mkv, "only_subs", side_effect=mkv.NoIndex):
            self.assertEqual(got, app.esub_make(r, tracks))
        self.assertEqual([got[n].count("-->") for n in (0, 1)], [140, 140])
        self.assertIn("00:03.250 --> 00:04.900\n<i>Battuta</i> 0", got[0])
        self.assertIn("Line 139\nsecond", got[1])

    def test_quello_che_non_ha_indice(self):
        with self.assertRaises(mkv.NoIndex):
            mkv.only_subs(str(self.senza), [0])
        with self.assertRaises(mkv.NoIndex):
            mkv.only_subs(str(self.folder / "ita.srt"), [0])
        r = self.row(42, self.senza)
        self.assertEqual(app.esub_make(r, app.sub_streams(r)), app.esub_make(self.row(41, self.film), app.sub_streams(r)))

    def test_solo_i_minuti_dopo(self):
        for path in (self.film, self.senza):
            r = self.row(43, path)
            t = app.sub_streams(r)[0]
            some, whole = self.lines(app.esub_make(r, [t], at=200)[0]), self.lines(app.esub_make(r, [t])[0])
            self.assertEqual([x for x in some if x[0] > 195], [x for x in whole if 195 < x[0] <= some[-1][0]])
            self.assertTrue(485 < some[-1][0] < 501, some[-1])

    def test_minuti_senza_battute(self):
        """I «forzati» sono poche battute in tutto il film: i minuti dopo un punto possono non averne nessuna."""
        for path in (self.film, self.senza):
            r = self.row(48, path)
            text = app.esub_make(r, [app.sub_streams(r)[0]], at=2000)[0]
            self.assertEqual((text[:6], self.lines(text)), ("WEBVTT", []))

    def test_se_ffmpeg_non_scrive_dice_perche(self):
        r = self.row(49, self.film)
        with mock.patch.object(mkv, "only_subs", return_value=b"non e' un film"), self.assertRaises(OSError) as no:
            app.esub_make(r, app.sub_streams(r))
        self.assertIn("Invalid data", str(no.exception))

    def test_subito_un_pezzo_poi_tutto(self):
        r = self.row(44, self.film)
        self.assertEqual([(x["label"], x["ready"]) for x in app.esub_info(r)],
                         [("Italiano · nel file", False), ("English · nel file", False)])
        with mock.patch.object(sottotitoli, "get_video", return_value=r):
            first = app.esubs_file(44, 0, at=100.0)
            self.assertEqual(first.status_code, 202)
            self.assertIn(b"Battuta</i> 20\n", first.body)
            self.assertNotIn(b"Battuta</i> 139", first.body)
            self.wait(44)
            whole = app.esubs_file(44, 0)
            self.assertEqual((whole.status_code, whole.body.count(b"-->")), (200, 140))
            self.assertEqual([(x["url"], x["ready"]) for x in app.esub_info(r)],
                             [("/api/esubs/44/0", True), ("/api/esubs/44/1", False)])
            # Le app fino alla 3.38 chiedono l'elenco, e aspettano che non ne manchino
            self.assertEqual(app.esubs_list(44)["pending"], 1)
            self.wait(44)
            self.assertEqual((app.esubs_list(44)["pending"], len(app.esubs_list(44)["subs"])), (0, 2))
            with self.assertRaises(HTTPException):
                app.esubs_file(44, 7)

    def test_se_non_si_leggono_si_puo_riprovare(self):
        r = self.row(45, self.film)
        with mock.patch.object(sottotitoli, "get_video", return_value=r):
            with mock.patch.object(sottotitoli, "esub_make", side_effect=OSError("disco staccato")):
                self.assertEqual(app.esubs_file(45, 0, at=0.0).status_code, 202)
                self.wait(45)
            self.assertEqual(app.esubs_list(45)["pending"], 0)
            with self.assertRaises(HTTPException):
                app.esubs_file(45, 0)
            self.assertEqual(app.esubs_file(45, 0).status_code, 202)
            self.wait(45)
            self.assertEqual(app.esubs_file(45, 0).status_code, 200)

    def test_trasmettendo_a_una_tv(self):
        """Nell'elenco del telecomando vengono dopo i file: il numero 1 e' la prima traccia."""
        r = self.row(47, self.film)
        side = self.folder / "film.en.srt"
        side.write_text("1\n00:00:01,000 --> 00:00:02,000\nBeside\n")
        self.addCleanup(side.unlink)
        with mock.patch.object(sottotitoli, "get_video", return_value=r), mock.patch.object(streaming, "get_video", return_value=r), \
                mock.patch.object(trasmetti, "get_video", return_value=r):
            self.assertEqual([app.cast_sub_ready(47, i) for i in (0, 1, 3)], [True, False, None])
            self.wait(47)
            self.assertTrue(app.cast_sub_ready(47, 1))
            tk = {"user": None, "item": 47, "plan": {}}
            self.assertIn(b"\nBeside", app.cast_sub(tk, 0, 0.0, "srt").body)
            self.assertIn(b"00:00:03,250 --> 00:00:04,900\n<i>Battuta</i> 0", app.cast_sub(tk, 1, 0.0, "srt").body)

    def test_l_episodio_dopo_li_trova_pronti(self):
        """Nella lingua accesa in questo, e una volta sola; se sono spenti non si prepara niente."""
        this, after = self.row(48, self.film), self.row(49, self.senza)
        app.esub_ahead(this, after)
        self.assertEqual((app.esub_ready(after), app.esub_jobs.get(49)), ({}, None))
        with mock.patch.object(sottotitoli, "get_video", return_value=this):
            app.esubs_file(48, 1)
        app.esub_ahead(this, after)
        self.wait(49)
        self.assertEqual(list(app.esub_ready(after)), [1])
        self.wait(48)
        with mock.patch.object(sottotitoli, "esub_prepare") as again:
            app.esub_ahead(this, after)
        again.assert_not_called()

    def test_una_traccia_vuota_non_si_offre(self):
        r = self.row(46, self.film)
        d = app.esub_dir(46)
        d.mkdir(parents=True)
        (d / "0.vtt").write_text("WEBVTT\n")
        (d / "stamp").write_text(app.esub_stamp(r["path"]))
        self.assertEqual([x["lang"] for x in app.esub_info(r)], ["en"])


if __name__ == "__main__":
    unittest.main()
