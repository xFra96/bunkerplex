"""Sottotitoli PGS (Blu-ray) letti come testo per la qualita' adattiva (Francesco 09/12).
Avvio (da server/): python -m unittest discover tests"""
import os
import shutil
import struct
import subprocess
import tempfile
import time
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
import pgs  # noqa: E402

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:          # senza Pillow si prova solo la lettura del formato
    Image = None


def seg(kind, pts, body):
    return b"PG" + struct.pack(">II", int(pts * 90000), 0) + bytes([kind]) + struct.pack(">H", len(body)) + body


def rle_encode(rows):
    out = bytearray()
    for row in rows:
        i = 0
        while i < len(row):
            c = row[i]
            j = i
            while j < len(row) and row[j] == c and j - i < 16383:
                j += 1
            n = j - i
            if c and n < 3:
                out += bytes([c]) * n
            elif c == 0:
                out += bytes([0, n]) if n < 64 else bytes([0, 0x40 | (n >> 8), n & 0xFF])
            else:
                out += bytes([0, 0x80 | n, c]) if n < 64 else bytes([0, 0xC0 | (n >> 8), n & 0xFF, c])
            i = j
        out += b"\0\0"
    return bytes(out)


def display(pts, end, rows, x=200, y=900):
    w, h = len(rows[0]), len(rows)
    pcs = struct.pack(">HHBHBBBB", 1920, 1080, 0x10, 1, 0x80, 0, 0, 1) + struct.pack(">HBBHH", 0, 0, 0, x, y)
    pal = bytes([0, 0]) + bytes([1, 235, 128, 128, 255]) + bytes([2, 16, 128, 128, 255])
    data = rle_encode(rows)
    ods = struct.pack(">HBB", 0, 0, 0xC0) + struct.pack(">I", len(data) + 4)[1:] + struct.pack(">HH", w, h) + data
    clear = struct.pack(">HHBHBBBB", 1920, 1080, 0x10, 2, 0, 0, 0, 0)
    return (seg(pgs.PCS, pts, pcs) + seg(pgs.PDS, pts, pal) + seg(pgs.ODS, pts, ods) + seg(pgs.END, pts, b"")
            + seg(pgs.PCS, end, clear) + seg(pgs.END, end, b""))


def text_rows(text):
    font = None
    for f in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
              "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"):
        try:
            font = ImageFont.truetype(f, 46)
            break
        except OSError:
            continue
    img = Image.new("L", (1000, 70), 0)
    ImageDraw.Draw(img).text((10, 5), text, fill=1, font=font or ImageFont.load_default())
    return [bytes(img.getpixel((x, y)) for x in range(img.width)) for y in range(img.height)]


class Formato(unittest.TestCase):
    def test_tempi_e_immagine(self):
        rows = [bytes([0] * 10 + [1] * 30 + [0] * 10)] * 8
        sets = pgs.display_sets(display(1.5, 4.0, rows) + display(10.0, 12.25, rows))
        self.assertEqual([(round(a, 2), round(b, 2)) for a, b, *_ in sets], [(1.5, 4.0), (10.0, 12.25)])
        w, h, img = sets[0][2:]
        self.assertEqual((w, h), (50, 8))
        self.assertEqual(img[0][15], 255 - 235)      # testo chiaro -> scuro
        self.assertEqual(img[0][0], 255)              # trasparente -> bianco

    def test_vtt_e_lingua(self):
        self.assertEqual(pgs.stamp(3725.5), "01:02:05.500")
        self.assertEqual(pgs.lang_for("ita", {"ita", "eng"}), "ita")
        self.assertEqual(pgs.lang_for("jpn", {"ita", "eng"}), "eng")


@unittest.skipUnless(Image and pgs.tesseract() and "eng" in pgs.tess_langs(), "serve tesseract")
class Lettura(unittest.TestCase):
    def test_legge_il_testo(self):
        data = (display(1.0, 3.0, text_rows("Ciao a tutti")) + display(5.0, 7.0, text_rows("Dove sei andato?")))
        vtt = pgs.sup_to_vtt(data, "ita" if "ita" in pgs.tess_langs() else "eng")
        self.assertIn("00:00:01.000 --> 00:00:03.000", vtt)
        self.assertIn("Ciao a tutti", vtt)
        self.assertIn("Dove sei andato?", vtt)


@unittest.skipUnless(shutil.which("ffmpeg"), "serve ffmpeg")
class NelFile(unittest.TestCase):
    def test_testo_estratto_una_volta(self):
        d = tempfile.mkdtemp()
        srt = os.path.join(d, "a.srt")
        with open(srt, "w") as f:
            f.write("1\n00:00:01,000 --> 00:00:02,500\nBuongiorno\n")
        mkv = os.path.join(d, "film.mkv")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=4",
                        "-i", srt, "-map", "0", "-map", "1", "-c:v", "libx264", "-c:s", "srt",
                        "-metadata:s:s:0", "language=ita", mkv], check=True)
        r = {"id": 41, "path": mkv, "tracks": app.probe(mkv)["tracks"]}
        self.assertEqual([(t["kind"], t["lang"]) for t in app.sub_streams(r)], [("text", "ita")])
        subs, pending = app.esub_info(r)
        self.assertEqual((subs, pending), ([], 1))
        app.esub_prepare(r)
        for _ in range(100):
            if not app.esub_jobs.get(41):
                break
            time.sleep(0.1)
        subs, pending = app.esub_info(r)
        self.assertEqual(pending, 0)
        self.assertEqual(subs[0]["label"], "Italiano · nel file")
        self.assertEqual(subs[0]["url"], "/api/esubs/41/0")
        self.assertIn("Buongiorno", app.esub_ready(r)[0].read_text())


if __name__ == "__main__":
    unittest.main()
