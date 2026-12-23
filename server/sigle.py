"""Sigle degli episodi: dove inizia e finisce quella iniziale, dove inizia quella
finale (i titoli di coda) e dove sta il riassunto («Nelle puntate precedenti»).
Servono al player per «Salta intro», «Salta riassunto» e per proporre il
prossimo episodio appena parte la sigla di chiusura.

Due fonti, in quest'ordine:
  1. i capitoli del file, quando hanno un nome chiaro ("Opening", "Intro",
     "Ending", "Credits"...): sono esatti;
  2. l'audio: la sigla e' uguale in tutti gli episodi della stagione. Si prende
     l'"impronta" (chromaprint, dentro ffmpeg) dell'inizio e della fine di ogni
     episodio e si cerca il tratto che due episodi hanno in comune.

Nei film (e negli episodi in cui l'audio non basta) i titoli di coda si
riconoscono dall'immagine: scritte chiare su fondo nero fino alla fine. Si
guardano pochi fotogrammi chiave negli ultimi minuti, uno alla volta.

Il riassunto e' fatto di spezzoni degli episodi prima: si cerca all'inizio
dell'episodio un gruppo di tratti brevi, ognuno uguale a un punto diverso
degli episodi precedenti (impronta di tutto il loro audio).

Le impronte restano in una cartella (si rifanno solo se il file cambia), cosi'
un episodio aggiunto dopo si confronta subito con quelli che c'erano.
Solo libreria standard: niente dipendenze.
"""
import gzip
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

POINT = 4096 / 3 / 11025        # secondi coperti da un punto dell'impronta (~0,124)
HEAD = 600                      # si guarda la sigla iniziale nei primi 10 minuti...
HEAD_SHARE = 0.4                # ...ma non oltre il 40% dell'episodio
TAIL = 420                      # la sigla finale negli ultimi 7 minuti
TAIL_SHARE = 0.35
MAX_BITS = 6                    # bit diversi (su 32) perche' due punti siano "uguali"
GAP = int(3.5 / POINT)          # buchi piu' corti di cosi' non spezzano un tratto in comune
INTRO_MIN, INTRO_MAX = 12, 150
CREDITS_MIN = 15
RECAP_CLIP = int(2 / POINT)     # spezzone piu' corto che conta (2 s)
RECAP_JOIN = 8                  # spezzoni a meno di 8 s l'uno dall'altro: stesso riassunto
RECAP_MIN, RECAP_MAX = 15, 300  # durata del riassunto
RECAP_START = 45                # inizia entro 45 s dall'inizio (o dalla fine della sigla)
RECAP_LOOSE = 60                # spezzoni radi: fino a 60 s l'uno dall'altro...
RECAP_SPREAD = 30               # ...ma presi da punti lontani almeno 30 s negli episodi prima
SUB_GAP = 25                    # battute ripetute a meno di 25 s: stesso riassunto
SUB_SAID_GAP = 45               # dopo la formula: battute ripetute fino a 45 s l'una dall'altra
                                # (le altre vengono da episodi piu' vecchi, non confrontati)
SUB_HEAD = 600                  # i sottotitoli dell'episodio si leggono fino a qui
MIN_EPISODE = 8 * 60            # episodi piu' corti: niente ricerca nell'audio

INTRO_NAMES = re.compile(
    r"^\s*(op(ening)?(\s*\d+)?|intro(duction)?|sigla(\s+(iniziale|di\s+apertura))?|"
    r"title\s+sequence|opening\s+(credits|titles|song|theme)|main\s+titles?|generique(\s+debut)?)\s*$", re.I)
RECAP_NAMES = re.compile(
    r"^\s*(recap|previously(\s+on.*)?|riassunto|nelle\s+puntate\s+precedenti|"
    r"nell['’]?\s*episodio\s+precedente|zuvor|anteriormente|precedemment|resume|"
    # «Prologo» (es. Dragon Ball Z): il riassunto narrato prima della sigla. Solo se breve
    # e mai nel primo episodio (li' e' una scena vera): vedi from_chapters e sigle_giro.py
    r"prolog(o|ue)?)\s*$", re.I)
PROLOGUE = re.compile(r"^\s*prolog", re.I)
# «Nelle puntate precedenti» detto (e scritto nei sottotitoli) all'inizio del riassunto
RECAP_SAY = re.compile(
    r"^(nelle|negli|nella|nell)\s+(puntat\w*|episod\w*)\s+precedent\w*|^(precedentemente|in\s+precedenza|"
    r"previously|anteriormente|precedemment|zuvor|last\s+time|finora)\b|^nell\s+episodio\s+precedente")
CREDITS_NAMES = re.compile(
    r"^\s*(ed(\s*\d+)?|ending(\s*\d+)?|end(ing)?\s+(credits|titles|song|theme)|credits|outro|"
    r"titoli\s+di\s+coda|sigla\s+(finale|di\s+chiusura)|closing(\s+credits)?|generique(\s+fin)?)\s*$", re.I)


# ---- Capitoli -----------------------------------------------------------------

def from_chapters(path):
    """{'intro': (inizio, fine) | None, 'credits': inizio | None,
    'recap': (inizio, fine) | None} dai capitoli del file."""
    out = {"intro": None, "credits": None, "recap": None}
    try:
        res = subprocess.run(["ffprobe", "-v", "error", "-show_chapters", "-of", "json", str(path)],
                             capture_output=True, text=True, timeout=60)
        chapters = json.loads(res.stdout or "{}").get("chapters") or []
    except Exception:
        return out
    for c in chapters:
        name = str((c.get("tags") or {}).get("title") or "")
        try:
            start, end = float(c.get("start_time")), float(c.get("end_time"))
        except (TypeError, ValueError):
            continue
        if out["intro"] is None and INTRO_NAMES.match(name) and 5 <= end - start <= 240:
            out["intro"] = (start, end)
        elif (out["recap"] is None and RECAP_NAMES.match(name) and 5 <= end - start <= 420
              and (start <= 60 or not PROLOGUE.match(name))
              and (end - start <= 240 or not PROLOGUE.match(name))):
            out["recap"] = (start, end)
        elif out["credits"] is None and CREDITS_NAMES.match(name) and end - start >= 5:
            out["credits"] = start
    return out


# ---- Titoli di coda dall'immagine ---------------------------------------------
# Un fotogramma ogni CRED_STEP secondi negli ultimi minuti, rimpicciolito a 96x54 in
# grigi. "Titoli": quasi tutto nero con un po' di scritte chiare. Il primo tratto
# di titoli che dura almeno un minuto e copre gran parte di quello che resta del
# video (le scene dopo i titoli non lo rompono) e' l'inizio dei titoli di coda.

CRED_W, CRED_H = 96, 54
CRED_STEP = 10                   # secondi tra un fotogramma e l'altro (poi si affina a 2 s)
CRED_MAX = 20 * 60               # al massimo gli ultimi 20 minuti...
CRED_SHARE = 0.2                 # ...e non oltre l'ultimo 20% del video
CRED_RUN = 6                     # fotogrammi di fila (quasi tutti titoli) per iniziare: ~1 minuto
CRED_COVER = 0.6                 # da li' alla fine almeno il 60% e' titoli o nero


def frame_at(path, t, nice=True):
    """Fotogramma chiave vicino al secondo t (quello prima): 96x54 grigi, o None."""
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-skip_frame", "nokey",
           "-noaccurate_seek", "-ss", f"{max(0.0, t):.2f}", "-i", str(path), "-map", "0:v:0",
           "-an", "-sn", "-dn", "-frames:v", "1", "-vf", f"scale={CRED_W}:{CRED_H},format=gray",
           "-f", "rawvideo", "-"]
    if nice and hasattr(os, "nice"):
        cmd = ["nice", "-n", "15"] + cmd
        if shutil.which("ionice"):
            cmd = ["ionice", "-c", "3"] + cmd
    try:
        out = subprocess.run(cmd, capture_output=True, timeout=60).stdout
    except Exception:
        return None
    return out if len(out) >= CRED_W * CRED_H else None


def frame_kind(px):
    """'c' scritte chiare su nero, 'b' tutto nero, 'n' una scena qualunque.
    Si guarda solo la parte centrale: le bande nere dei film larghi non contano."""
    top, bottom = int(CRED_H * 0.14), int(CRED_H * 0.86)
    area = px[top * CRED_W:bottom * CRED_W]
    dark = sum(1 for v in area if v < 40)
    bright = sum(1 for v in area if v > 95)
    n = len(area)
    if dark < n * 0.8:
        return "n"
    return "c" if n * 0.002 <= bright <= n * 0.2 else "b"


def credits_from_kinds(times, kinds):
    """Il primo istante in cui partono i titoli (o None): CRED_RUN fotogrammi di fila
    con almeno 2 su 3 di titoli (il nero conta come titoli, ma ci vuole qualche scritta)
    e da li' alla fine almeno CRED_COVER di titoli o nero."""
    ok = [k in "cb" for k in kinds]
    for i in range(len(kinds)):
        if kinds[i] != "c" or i + CRED_RUN > len(kinds):
            continue
        run = kinds[i:i + CRED_RUN]
        if sum(1 for k in run if k in "cb") < CRED_RUN - 1 or run.count("c") < CRED_RUN // 2:
            continue
        rest = ok[i:]
        if sum(rest) >= len(rest) * CRED_COVER:
            return i
    return None


def credits_by_image(path, duration, nice=True, stop=None, window=None):
    """Inizio dei titoli di coda guardando i fotogrammi (secondi) o None.
    window: quanti secondi finali guardare (di serie CRED_MAX / CRED_SHARE)."""
    if duration <= 0:
        return None
    span = window or min(CRED_MAX, duration * CRED_SHARE)
    start = max(0.0, duration - span)
    times, kinds = [], []
    t = start
    while t < duration - 3:
        if stop and stop():
            return None
        px = frame_at(path, t, nice)
        if px is None:
            if not times and t > start + 3 * CRED_STEP:
                return None              # il video non si legge
        else:
            times.append(t)
            kinds.append(frame_kind(px))
        t += CRED_STEP
    i = credits_from_kinds(times, kinds)
    if i is None:
        return None
    # Si affina tra il fotogramma prima (scena) e il primo dei titoli: il primo punto da
    # cui in poi sono tutti titoli o nero. Il fotogramma preso e' quello chiave prima di t,
    # quindi i titoli sono gia' partiti: la scheda non arriva mai in anticipo.
    best = times[i]
    lo = times[i - 1] if i > 0 else max(0.0, times[i] - CRED_STEP)
    t = best - 2
    while t > lo:
        if stop and stop():
            return best
        px = frame_at(path, t, nice)
        if px is None or frame_kind(px) == "n":
            break
        best = t
        t -= 2
    return best


# ---- Impronte dell'audio ------------------------------------------------------

def windows(duration):
    """I due tratti da confrontare: (inizio, durata) all'inizio e alla fine."""
    head = min(HEAD, duration * HEAD_SHARE)
    tail = min(TAIL, duration * TAIL_SHARE)
    return (0.0, head), (max(0.0, duration - tail), tail)


def fingerprint(path, start, length, nice=True, stop=None):
    """L'impronta di un tratto di audio: un numero a 32 bit ogni ~0,124 s.
    stop(): se diventa vero (qualcuno inizia a guardare) si lascia perdere."""
    fd, tmp = tempfile.mkstemp(suffix=".fp")
    os.close(fd)
    try:
        cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-y"]
        if start > 0:
            cmd += ["-ss", f"{start:.2f}"]
        cmd += ["-t", f"{length:.2f}", "-i", str(path), "-map", "0:a:0", "-vn", "-sn", "-dn",
                "-ac", "1", "-f", "chromaprint", "-fp_format", "raw", tmp]
        if nice and hasattr(os, "nice"):
            cmd = ["nice", "-n", "15"] + cmd
            # Anche il disco: legge solo quando nessun altro lo sta usando
            if shutil.which("ionice"):
                cmd = ["ionice", "-c", "3"] + cmd
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        waited = 0.0
        while True:
            try:
                proc.wait(timeout=2)
                break
            except subprocess.TimeoutExpired:
                waited += 2
                if waited > max(120, length) or (stop and stop()):
                    proc.kill()
                    proc.wait()
                    return []
        raw = Path(tmp).read_bytes()
        return list(struct.unpack(f"<{len(raw) // 4}I", raw[:len(raw) // 4 * 4]))
    except Exception:
        return []
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def cached(folder, key, path, start, length, nice=True, stop=None):
    """Come fingerprint(), ma tenendo da parte il risultato (key cambia se cambia il file)."""
    f = Path(folder) / f"{key}.fp.gz"
    try:
        raw = gzip.decompress(f.read_bytes())
        return list(struct.unpack(f"<{len(raw) // 4}I", raw))
    except (OSError, EOFError, struct.error, gzip.BadGzipFile):
        pass
    points = fingerprint(path, start, length, nice, stop)
    if points:
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(gzip.compress(struct.pack(f"<{len(points)}I", *points)))
        except OSError:
            pass
    return points


def common(a, b, min_len):
    """Il tratto piu' lungo che le due impronte hanno in comune, anche se in punti
    diversi dei due episodi (una scena prima della sigla, un riassunto...).
    Restituisce ((inizio_a, fine_a), (inizio_b, fine_b)) in secondi, oppure None."""
    if len(a) < 20 or len(b) < 20:
        return None
    where = {}
    for j, v in enumerate(b):
        where.setdefault(v, []).append(j)
    shifts = Counter()
    for i, v in enumerate(a):
        for j in where.get(v, ()):
            shifts[j - i] += 1
    best = None
    for shift, hits in shifts.most_common(40):
        if hits < 3:
            break
        lo, hi = max(0, -shift), min(len(a), len(b) - shift)
        run_start = last = -1
        for i in range(lo, hi):
            if (a[i] ^ b[i + shift]).bit_count() > MAX_BITS:
                continue
            if last < 0 or i - last > GAP:
                run_start = i
            last = i
            if best is None or last - run_start > best[1] - best[0]:
                best = (run_start, last, shift)
    if best is None or (best[1] - best[0]) * POINT < min_len:
        return None
    s, e, shift = best
    return (s * POINT, (e + 1) * POINT), ((s + shift) * POINT, (e + 1 + shift) * POINT)


def find_intro(a, b):
    """Sigla iniziale dell'episodio 'a' (impronta dei suoi primi minuti), confrontato con 'b'."""
    m = common(a, b, INTRO_MIN)
    if not m:
        return None
    (s, e), _ = m
    if e - s > INTRO_MAX:
        return None
    return s, e


def find_credits(a, b, a_start):
    """Inizio della sigla finale dell'episodio 'a' (impronta dei suoi ultimi minuti,
    che iniziano al secondo a_start), confrontato con 'b'."""
    m = common(a, b, CREDITS_MIN)
    if not m:
        return None
    (s, _), _ = m
    return a_start + s


def _runs(a, b, shift_hits):
    """Tratti di 'a' uguali a 'b', uno per spostamento: [(inizio, fine, spostamento)]
    in punti. Si parte dai punti identici e ci si allarga finche' resta simile."""
    out = []
    for shift, seeds in shift_hits.items():
        upto = -1
        for i in sorted(seeds):
            if i <= upto:
                continue
            good, first, last = 0, i, i
            k = i
            while k >= 0 and 0 <= k + shift < len(b) and i - k <= 4000:
                if (a[k] ^ b[k + shift]).bit_count() <= MAX_BITS:
                    first, good = k, good + 1
                elif first - k > RECAP_CLIP // 2:
                    break
                k -= 1
            k = i + 1
            while k < len(a) and k + shift < len(b):
                if (a[k] ^ b[k + shift]).bit_count() <= MAX_BITS:
                    last, good = k, good + 1
                elif k - last > RECAP_CLIP // 2:
                    break
                k += 1
            upto = last
            if last - first >= RECAP_CLIP and good >= (last - first + 1) * 0.5:
                out.append((first, last + 1, shift))
    return out


# ---- Riassunto dai sottotitoli ------------------------------------------------
# Il modo piu' sicuro: le battute del riassunto sono le stesse (parola per parola)
# di quelle degli episodi prima, e spesso c'e' scritto «Nelle puntate precedenti».
# Serve una traccia di sottotitoli di testo (non a immagine) nella stessa lingua.

SUB_TEXT = {"subrip", "ass", "ssa", "mov_text", "webvtt", "text"}
# A immagini (DVD, Blu-ray): si leggono con tesseract (vedi read_image_subs)
SUB_IMAGE = {"dvd_subtitle", "hdmv_pgs_subtitle", "dvb_subtitle"}
IMG_FPS = 2                      # fotogrammi al secondo guardati per vedere quando cambiano
IMG_W = 960                      # larghezza massima a cui si leggono


def sub_tracks(path):
    """Le tracce di sottotitoli del file, le migliori prima: [(indice, lingua)].
    Prima quelle di testo, poi quelle a immagini (solo se c'e' tesseract per leggerle);
    prima la lingua del primo audio, mai i «forzati» (solo poche righe)."""
    try:
        res = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)],
                             capture_output=True, text=True, timeout=60)
        streams = json.loads(res.stdout or "{}").get("streams") or []
    except Exception:
        return []
    audio = next((x for x in streams if x.get("codec_type") == "audio"), {})
    alang = str((audio.get("tags") or {}).get("language") or "").lower()
    out = []
    images = bool(shutil.which("tesseract"))
    for x in streams:
        codec = x.get("codec_name")
        if x.get("codec_type") != "subtitle" or not (codec in SUB_TEXT or (images and codec in SUB_IMAGE)):
            continue
        tags = x.get("tags") or {}
        title = str(tags.get("title") or "").lower()
        if (x.get("disposition") or {}).get("forced") or re.search(r"forc|forz", title):
            continue
        lang = str(tags.get("language") or "und").lower()
        sdh = bool(re.search(r"sdh|\bhi\b|\bcc\b", title))
        out.append(((codec in SUB_IMAGE, lang != alang, sdh, x.get("index", 0)), x.get("index", 0), lang))
    return [(i, lang) for _, i, lang in sorted(out)]


def sub_norm(text):
    """Una battuta senza formattazione, maiuscole e punteggiatura."""
    text = re.sub(r"<[^>]+>|\{[^}]*\}|\[[^\]]*\]|\([^)]*\)|\\N", " ", text.lower())
    return " ".join(re.findall(r"\w+", text))


def _stream(path, index):
    try:
        res = subprocess.run(["ffprobe", "-v", "error", "-select_streams", str(index), "-show_streams",
                              "-of", "json", str(path)], capture_output=True, text=True, timeout=60)
        return (json.loads(res.stdout or "{}").get("streams") or [{}])[0]
    except Exception:
        return {}


def read_image_subs(path, index, info, length=None, nice=True, stop=None):
    """Le battute di una traccia a immagini: le si disegna su un fondo nero (IMG_FPS
    fotogrammi al secondo, in grigi), si guarda quando l'immagine cambia e tesseract
    legge una volta sola ogni sottotitolo diverso. [(inizio, fine, testo)], None se
    interrotto."""
    import pgs
    w, h = int(info.get("width") or 720), int(info.get("height") or 576)
    if w > IMG_W:
        w, h = IMG_W, int(h * IMG_W / w) // 2 * 2
    w, h = max(64, w // 2 * 2), max(64, h)
    lang = pgs.lang_for(str((info.get("tags") or {}).get("language") or ""), pgs.tess_langs())
    if not lang:
        return []
    if not length:
        try:
            res = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
                                  "default=nw=1:nk=1", str(path)], capture_output=True, text=True, timeout=60)
            length = float(res.stdout.strip())
        except Exception:
            return []
    # Il fondo nero dura quanto il tratto da leggere: i sottotitoli ci vengono disegnati sopra
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-t", f"{length:.1f}",
           "-i", str(path), "-f", "lavfi", "-i", f"color=c=black:s={w}x{h}:r={IMG_FPS}:d={length:.1f}",
           "-filter_complex", f"[0:{index}]scale={w}:{h}[s];[1:v][s]overlay=eof_action=pass,format=gray[o]",
           "-map", "[o]", "-f", "rawvideo", "-pix_fmt", "gray", "-"]
    if nice and hasattr(os, "nice"):
        cmd = ["nice", "-n", "15"] + cmd
        if shutil.which("ionice"):
            cmd = ["ionice", "-c", "3"] + cmd
    size = w * h
    ink = bytes(1 if v >= 128 else 0 for v in range(256))
    invert = bytes(255 - v for v in range(256))
    shots, cur = [], None          # [inizio, fine, fotogramma] di ogni sottotitolo
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except Exception:
        return []
    try:
        k = 0
        while True:
            f = proc.stdout.read(size)
            if len(f) < size:
                break
            if k % (IMG_FPS * 30) == 0 and stop and stop():
                proc.kill()
                return None
            t = k / IMG_FPS
            k += 1
            if max(f) < 128:                          # niente scritto
                cur = None
                continue
            sig = f[::7].translate(ink)
            if cur and cur[3] == sig:
                cur[1] = t + 1 / IMG_FPS
                continue
            cur = [t, t + 1 / IMG_FPS, f, sig]
            shots.append(cur)
    finally:
        try:
            proc.kill()
        except Exception:
            pass
        proc.wait()
    items = []
    for start, end, f, _ in shots:
        rows = [f[r * w:(r + 1) * w] for r in range(h)]
        lit = [r for r, row in enumerate(rows) if max(row) >= 128]
        top, bottom = max(0, lit[0] - 4), min(h, lit[-1] + 5)
        items.append((w, bottom - top, [row.translate(invert) for row in rows[top:bottom]]))
    texts = []
    for i in range(0, len(items), pgs.PAGE):
        if stop and stop():
            return None
        try:
            texts += pgs.ocr_page(items[i:i + pgs.PAGE], lang)
        except Exception:
            texts += [""] * len(items[i:i + pgs.PAGE])
    cues = []
    for (start, end, _, _), text in zip(shots, texts):
        text = sub_norm(text.replace("\n", " "))
        if text:
            cues.append((round(start, 2), round(end, 2), text))
    return cues


def read_subs(path, index, length=None, nice=True, stop=None):
    """Le battute di una traccia: [(inizio, fine, testo normalizzato)]."""
    info = _stream(path, index)
    if info.get("codec_name") in SUB_IMAGE:
        return read_image_subs(path, index, info, length, nice, stop)
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error"]
    if length:
        cmd += ["-t", f"{length:.1f}"]
    cmd += ["-i", str(path), "-map", f"0:{index}", "-f", "srt", "-"]
    if nice and hasattr(os, "nice"):
        cmd = ["nice", "-n", "15"] + cmd
        if shutil.which("ionice"):
            cmd = ["ionice", "-c", "3"] + cmd
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        waited, out = 0.0, b""
        while True:
            try:
                out, _ = proc.communicate(timeout=2)
                break
            except subprocess.TimeoutExpired:
                waited += 2
                if waited > 300 or (stop and stop()):
                    proc.kill()
                    proc.communicate()
                    return None
    except Exception:
        return []
    cues = []
    for blk in re.split(r"\r?\n\s*\r?\n", out.decode("utf-8", "replace")):
        m = re.search(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)", blk)
        if not m:
            continue
        g = [int(v) for v in m.groups()]
        start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000
        end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000
        text = sub_norm(blk[m.end():])
        if text:
            cues.append((round(start, 2), round(end, 2), text))
    return cues


def subs_cached(folder, key, path, index, length=None, nice=True, stop=None):
    f = Path(folder) / f"{key}.json.gz"
    try:
        return [tuple(c) for c in json.loads(gzip.decompress(f.read_bytes()))]
    except (OSError, EOFError, ValueError, gzip.BadGzipFile):
        pass
    cues = read_subs(path, index, length, nice, stop)
    if cues is not None:
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(gzip.compress(json.dumps(cues).encode()))
        except OSError:
            pass
    return cues


def find_recap_subs(cues, prev_lines, after=0.0, skip=()):
    """Riassunto dalle battute dell'episodio (cues) e dalle battute degli episodi prima
    (prev_lines: un insieme per episodio). skip: tratti da ignorare (la sigla, che
    spesso ha il testo della canzone). (inizio, fine) in secondi, oppure None."""
    if isinstance(prev_lines, (set, frozenset)):
        prev_lines = [prev_lines]
    seen = Counter(t for _, _, t in cues)
    def repeated(t):
        # Battute vere (non «Sì.», «Andiamo!»), che nell'episodio non tornano di continuo
        if len(t) < 12 or len(t.split()) < 3 or seen[t] > 2:
            return False
        n = sum(1 for p in prev_lines if t in p)
        # In tutti gli episodi prima: la canzone della sigla o una frase fissa, non un riassunto
        return n >= 1 and (n < len(prev_lines) or len(prev_lines) == 1)
    cues = [c for c in cues if not any(min(c[1], y) - max(c[0], x) > 0.3 for x, y in skip)]
    begin = None
    for k, (s, e, t) in enumerate(cues):
        if s > SUB_HEAD:
            break
        said = bool(RECAP_SAY.match(t))
        if not said and not repeated(t):
            continue
        if not (s <= RECAP_START or (after and after - 5 <= s <= after + RECAP_START)):
            continue
        begin = k
        break
    if begin is None:
        return None
    start = cues[begin][0]
    said = bool(RECAP_SAY.match(cues[begin][2]))
    last, hits, places = None, 0, set()
    for s, e, t in cues[begin + (1 if said else 0):]:
        if last is not None and s > last + (SUB_SAID_GAP if said else SUB_GAP):
            break
        if repeated(t):
            last, hits = e, hits + 1
            places.add(t)
        # Dopo «Nelle puntate precedenti» le prime battute possono venire da episodi piu'
        # vecchi (non confrontati): si aspetta di piu' la prima uguale
        elif last is None and s > start + (SUB_SAID_GAP if said else SUB_GAP):
            break
    if last is None or len(places) < (2 if said else 3) or last - start > RECAP_MAX:
        return None
    if start <= 8:
        start = 0.0
    elif after and -2 <= start - after <= 8:
        start = after
    return start, last + 1.0


def find_recap(a, others, skip=(), after=0.0):
    """Riassunto all'inizio dell'episodio 'a' (impronta dei suoi primi minuti).
    others: [(impronta di tutto un episodio precedente, tratti da ignorare in quello)].
    skip: tratti di 'a' da ignorare (la sua sigla). after: fine della sigla, se il
    riassunto viene dopo. (inizio, fine) in secondi, oppure None."""
    if len(a) < 20:
        return None
    clips = []
    for ep, (b, b_skip) in enumerate(others):
        if len(b) < 20:
            continue
        where = {}
        for j, v in enumerate(b):
            where.setdefault(v, []).append(j)
        hits = {}
        for i, v in enumerate(a):
            js = where.get(v, ())
            if len(js) > 8:          # silenzio o rumore di fondo: uguale ovunque
                continue
            for j in js:
                hits.setdefault(j - i, []).append(i)
        for s, e, shift in _runs(a, b, hits):
            bs, be = (s + shift) * POINT, (e + shift) * POINT
            if any(min(be, y) - max(bs, x) > 1 for x, y in b_skip):
                continue
            clips.append((s * POINT, e * POINT, (shift * POINT) // 2, ep, bs))
    # (un secondo di margine: i punti dell'impronta non cadono proprio sul bordo)
    clips = [c for c in clips if not any(min(c[1], y) - max(c[0], x) > 1 for x, y in skip)
             and c[1] - c[0] <= 60]
    if not clips:
        return None
    # (all'inizio di ogni episodio c'e' spesso lo stesso logo: non conta)
    clips = sorted(c for c in clips if c[4] > 5)
    found = _recap_groups(clips, RECAP_JOIN, after, strict=True)
    # Spezzoni radi (il riassunto e' montato, con musica e voce sopra: solo qualche
    # pezzo si riconosce) ma presi da punti lontani degli episodi prima
    return found or _recap_groups(clips, RECAP_LOOSE, after, strict=False)


def _recap_groups(clips, join, after, strict):
    groups, cur = [], None
    for s, e, sh, ep, bs in clips:
        if cur and s <= cur["e"] + join:
            cur["e"] = max(cur["e"], e)
            cur["got"].append((s, e))
            cur["shifts"].add(sh)
            cur["clips"].append((s, e, ep, bs))
        else:
            cur = {"s": s, "e": e, "got": [(s, e)], "shifts": {sh}, "clips": [(s, e, ep, bs)]}
            groups.append(cur)
    for g in groups:
        span = g["e"] - g["s"]
        if not (g["s"] <= RECAP_START or (after and after - 5 <= g["s"] <= after + RECAP_START)):
            continue
        covered, end = 0.0, -1.0
        for s, e in sorted(g["got"]):
            s = max(s, end)
            if e > s:
                covered += e - s
                end = e
        # Piu' spezzoni separati, ognuno da un punto lontano dagli altri negli episodi
        # prima: un riassunto montato, non una canzone o un rumore che torna
        picked, end = [], -1.0
        for s, e, ep, bs in sorted(g["clips"]):
            if s >= end - 0.5 and all(ep != q or abs(bs - b2) >= RECAP_SPREAD for q, b2 in picked):
                picked.append((ep, bs))
                end = e
        ok = len(picked) >= 3 and len(g["shifts"]) >= 3 and covered >= span * (0.45 if strict else 0.12)
        if RECAP_MIN <= span <= RECAP_MAX and ok:
            start = g["s"]
            # «Nelle puntate precedenti...» detto all'inizio (con pochi spezzoni riconosciuti
            # il primo puo' arrivare piu' tardi)
            if start <= (8 if strict else 20):
                start = 0.0
            elif after and -2 <= start - after <= 8:
                start = after
            if g["e"] > start:
                return start, g["e"]
    return None
