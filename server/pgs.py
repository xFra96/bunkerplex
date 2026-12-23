"""Sottotitoli PGS (quelli «a immagini» dei Blu-ray) trasformati in testo WebVTT.

Servono quando il video arriva convertito (qualita' adattiva, conversione, browser):
li' le immagini dei sottotitoli non viaggiano con il video, il testo si'.

1. Si legge il file .sup (estratto da ffmpeg con -c:s copy): ogni «display set» dice
   quando compare un sottotitolo, con le sue immagini (RLE) e la tavolozza.
2. Le immagini diventano grigie, testo scuro su bianco (come una pagina stampata).
3. Si mettono una sotto l'altra, a gruppi, e tesseract le legge in una volta sola:
   dalla posizione di ogni parola si capisce di quale sottotitolo e'.
"""
import os
import re
import shutil
import struct
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

PCS, WDS, PDS, ODS, END = 0x16, 0x17, 0x14, 0x15, 0x80
GAP = 40                 # righe bianche tra un sottotitolo e l'altro nella pagina per tesseract
PAGE = 20                # sottotitoli per pagina
TESS_LANGS = {"it": "ita", "ita": "ita", "en": "eng", "eng": "eng", "es": "spa", "spa": "spa",
              "fr": "fra", "fre": "fra", "fra": "fra", "de": "deu", "ger": "deu", "deu": "deu"}


def segments(data):
    """(pts in secondi, tipo, contenuto) di ogni segmento del .sup."""
    i, n = 0, len(data)
    while i + 13 <= n:
        if data[i:i + 2] != b"PG":
            i += 1                       # file rovinato: si cerca il segmento dopo
            continue
        pts = struct.unpack(">I", data[i + 2:i + 6])[0] / 90000.0
        kind = data[i + 10]
        size = struct.unpack(">H", data[i + 11:i + 13])[0]
        yield pts, kind, data[i + 13:i + 13 + size]
        i += 13 + size


def rle(data, w, h):
    """Le righe di indici di colore di un oggetto (RLE dei PGS)."""
    rows, row = [], bytearray()
    i, n = 0, len(data)
    while i < n and len(rows) < h:
        b = data[i]
        i += 1
        if b:
            row.append(b)
            continue
        if i >= n:
            break
        b2 = data[i]
        i += 1
        if b2 == 0:                      # fine riga
            rows.append(bytes(row[:w].ljust(w, b"\0")))
            row = bytearray()
            continue
        top = b2 & 0xC0
        run = b2 & 0x3F
        if top & 0x40:
            run = (run << 8) | data[i]
            i += 1
        color = 0
        if top & 0x80:
            color = data[i]
            i += 1
        row += bytes([color]) * run
    while len(rows) < h:
        rows.append(bytes(w))
    return rows


def gray_table(palette):
    """Indice -> grigio: dove il sottotitolo e' chiaro e coprente, scuro (testo su carta)."""
    t = bytearray([255] * 256)
    for idx, (y, a) in palette.items():
        t[idx] = 255 - (y * a // 255)
    return bytes(t)


def display_sets(data):
    """[(inizio, fine, larghezza, altezza, righe grigie)] dei sottotitoli del .sup."""
    out = []
    palette, objects, comp = {}, {}, None
    cur = None                           # sottotitolo sullo schermo: (inizio, immagine)
    for pts, kind, seg in segments(data):
        if kind == PCS and len(seg) >= 11:
            if cur:
                out.append((cur[0], pts) + cur[1])
                cur = None
            state = seg[7]
            if state & 0x80 or state & 0x40:     # epoch start / acquisition point: si riparte da capo
                objects = {}
            count = seg[10]
            comp, j = [], 11
            for _ in range(count):
                if j + 8 > len(seg):
                    break
                oid, _, crop, x, y = struct.unpack(">HBBHH", seg[j:j + 8])
                comp.append((oid, x, y))
                j += 16 if crop & 0x80 else 8
            comp = (pts, comp)
        elif kind == PDS and len(seg) >= 2:
            for j in range(2, len(seg) - 4, 5):
                idx, y, _cr, _cb, a = seg[j:j + 5]
                palette[idx] = (y, a)
        elif kind == ODS and len(seg) >= 4:
            oid = struct.unpack(">H", seg[0:2])[0]
            flag = seg[3]
            if flag & 0x80 and len(seg) >= 11:
                w, h = struct.unpack(">HH", seg[7:11])
                objects[oid] = [w, h, bytearray(seg[11:])]
            elif oid in objects:
                objects[oid][2] += seg[4:]
        elif kind == END and comp:
            start, parts = comp
            comp = None
            img = compose(parts, objects, palette)
            if img:
                cur = (start, img)
    return out


def compose(parts, objects, palette):
    """Gli oggetti di un sottotitolo (una o due righe) in un'unica immagine grigia."""
    found = [(x, y, objects[oid]) for oid, x, y in parts if oid in objects]
    if not found:
        return None
    x0 = min(x for x, _, _ in found)
    y0 = min(y for _, y, _ in found)
    x1 = max(x + o[0] for x, _, o in found)
    y1 = max(y + o[1] for _, y, o in found)
    w, h = x1 - x0, y1 - y0
    if w <= 0 or h <= 0 or w * h > 4_000_000:
        return None
    table = gray_table(palette)
    canvas = [bytearray([255] * w) for _ in range(h)]
    for x, y, (ow, oh, raw) in found:
        for r, line in enumerate(rle(bytes(raw), ow, oh)):
            g = line.translate(table)
            dst = canvas[y - y0 + r]
            dst[x - x0:x - x0 + ow] = g
    if all(min(row) > 200 for row in canvas):    # niente di scritto (sottotitolo vuoto)
        return None
    return (w, h, [bytes(r) for r in canvas])


def pgm(path, width, rows):
    with open(path, "wb") as f:
        f.write(b"P5\n%d %d\n255\n" % (width, len(rows)))
        for r in rows:
            f.write(r.ljust(width, b"\xff"))


def tesseract():
    return shutil.which("tesseract")


def tess_langs():
    exe = tesseract()
    if not exe:
        return set()
    try:
        out = subprocess.run([exe, "--list-langs"], capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return set()
    return {x.strip() for x in out.splitlines()[1:] if x.strip()}


def ocr_page(items, lang):
    """Legge un gruppo di sottotitoli in una volta: [testo] nello stesso ordine."""
    width = max(w for w, _, _ in items) + 2 * GAP
    rows, spans = [], []
    blank = b"\xff" * width
    for w, h, img in items:
        rows += [blank] * GAP
        top = len(rows)
        pad = b"\xff" * GAP
        rows += [pad + r for r in img]
        spans.append((top, top + h))
    rows += [blank] * GAP
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "pagina.pgm")
        pgm(src, width, rows)
        res = subprocess.run(["nice", "-n", "15", tesseract(), src, "stdout", "-l", lang, "--psm", "6", "tsv"],
                             capture_output=True, text=True, timeout=600, env=dict(os.environ, OMP_THREAD_LIMIT="1"))
    words = [[] for _ in items]
    for line in res.stdout.splitlines()[1:]:
        c = line.split("\t")
        if len(c) < 12 or c[0] != "5" or not c[11].strip():
            continue
        top, height = int(c[7]), int(c[9])
        mid = top + height // 2
        for k, (a, b) in enumerate(spans):
            if a - GAP // 2 <= mid < b + GAP // 2:
                words[k].append((int(c[2]), int(c[3]), int(c[4]), int(c[6]), c[11]))
                break
    out = []
    for ws in words:
        lines = {}
        for block, par, ln, left, text in ws:
            lines.setdefault((block, par, ln), []).append((left, text))
        txt = "\n".join(" ".join(t for _, t in sorted(v)) for _, v in sorted(lines.items()))
        out.append(clean(txt))
    return out


def clean(t):
    t = t.replace("|", "I").replace("’", "'").replace("‘", "'")
    t = re.sub(r"[ \t]+", " ", t)
    return "\n".join(x.strip() for x in t.splitlines() if x.strip())


def stamp(s):
    s = max(0.0, s)
    h, rest = divmod(s, 3600)
    m, sec = divmod(rest, 60)
    return "%02d:%02d:%06.3f" % (h, m, sec)


def sup_to_vtt(data, lang="eng"):
    """Il testo WebVTT dei sottotitoli di un .sup. Piu' pagine insieme: una lettura usa un processore solo."""
    subs = [s for s in display_sets(data) if s[1] > s[0]]
    pages = [[s[2:] for s in subs[i:i + PAGE]] for i in range(0, len(subs), PAGE)]
    with ThreadPoolExecutor(min(6, os.cpu_count() or 2)) as pool:
        texts = [t for page in pool.map(lambda items: ocr_page(items, lang), pages) for t in page]
    out = ["WEBVTT", ""]
    for (start, end, *_), text in zip(subs, texts):
        if text:
            out += [f"{stamp(start)} --> {stamp(min(end, start + 10))}", text, ""]
    return "\n".join(out) + "\n"


def lang_for(code, have):
    want = TESS_LANGS.get((code or "").lower())
    if want and want in have:
        return want
    return "eng" if "eng" in have else (sorted(have)[0] if have else "")
