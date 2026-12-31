"""Sigle degli episodi: dove inizia e finisce quella iniziale, dove inizia quella
finale (i titoli di coda) e dove sta il riassunto («Nelle puntate precedenti»).
Servono al player per «Salta intro», «Salta riassunto» e per proporre il
prossimo episodio appena parte la sigla di chiusura.

Tre fonti:
  1. i capitoli del file, quando hanno un nome chiaro ("Opening", "Intro",
     "Ending", "Credits"...): sono esatti;
  2. l'immagine, per i titoli di coda di film ed episodi: scritte chiare su
     fondo nero fino alla fine;
  3. l'audio, per la sigla iniziale (e per quella finale degli episodi in cui i
     titoli non sono su fondo nero): e' uguale in tutta la stagione. Si prende
     l'"impronta" (chromaprint, dentro ffmpeg) dell'inizio e della fine di ogni
     episodio e si cerca il tratto che due episodi hanno in comune.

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
import zlib
from collections import Counter
from pathlib import Path

POINT = 4096 / 3 / 11025        # secondi coperti da un punto dell'impronta (~0,124)
HEAD = 600                      # si guarda la sigla iniziale nei primi 10 minuti...
HEAD_SHARE = 0.4                # ...ma non oltre il 40% dell'episodio
TAIL = 420                      # la sigla finale negli ultimi 7 minuti
TAIL_SHARE = 0.35
MAX_BITS = 6                    # bit diversi (su 32) perche' due punti siano "uguali"
JOIN = int(20 / POINT)          # pezzi in comune a meno di 20 s: stessa sigla, con in mezzo un pezzo che cambia
INTRO_MIN, INTRO_MAX = 8, 150
CREDITS_MIN, CREDITS_MAX = 15, 300
SURE = 25                       # un tratto lungo cosi' basta che ce l'abbia un vicino; piu' corto, almeno due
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
SUB_READ = 3600                 # secondi per leggerli da un file intero, anche enorme: oltre, e' come se non ci fossero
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


def gently(cmd):
    """Il comando con la priorita' piu' bassa: legge dal disco solo quando nessun altro lo sta usando."""
    if hasattr(os, "nice"):
        cmd = ["nice", "-n", "15"] + cmd
        if shutil.which("ionice"):
            cmd = ["ionice", "-c", "3"] + cmd
    return cmd


# ---- Capitoli -----------------------------------------------------------------

def from_chapters(chapters):
    """{'intro': (inizio, fine) | None, 'credits': inizio | None,
    'recap': (inizio, fine) | None} dai capitoli del file (vedi chapter_list)."""
    out = {"intro": None, "credits": None, "recap": None}
    for start, end, name in chapters:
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
# Si guarda il video dal fondo, un pezzo per volta, finche' si trovano titoli: un fotogramma ogni CRED_STEP secondi,
# rimpicciolito e in grigi. L'inizio e' quello del tratto di titoli piu' lungo.

CRED_W, CRED_H = 192, 108
CRED_STEP = 2                    # secondi tra un fotogramma e l'altro
CRED_LOOK = 90                   # quanti secondi si guardano per volta
CRED_LEAST = 0.03                # almeno l'ultimo 3% del video: in un film dopo i titoli puo' esserci una scena
CRED_MAX, CRED_SHARE = 20 * 60, 0.2    # al massimo gli ultimi 20 minuti, e non oltre l'ultimo 20% del video
CRED_RUN = 5                     # fotogrammi con delle scritte perche' siano titoli di coda (10 s)
CRED_COVER = 0.6                 # da li' alla fine almeno il 60% e' titoli o nero
CRED_SCENE = 20                  # quaranta secondi di altro dopo i titoli: c'e' ancora una scena da vedere
CRED_LINES = re.compile(r"c[cb]*(?:n{1,4}[cb]+)*")     # un tratto di titoli: anche con qualcos'altro in mezzo, fino a 8 s


def frame_kind(px):
    """'c' scritte chiare su nero, 'b' tutto nero, 'n' una scena qualunque. Le scritte hanno tratti sottili e niente ai
    lati; in una scena buia le luci sono larghe, e fino al bordo qualcosa c'e' sempre.
    Si guarda solo la parte centrale: le bande nere dei film larghi non contano."""
    area = px[int(CRED_H * 0.14) * CRED_W:int(CRED_H * 0.86) * CRED_W]
    count = Counter(area)
    back = max(count, key=count.get)                   # il fondo: il grigio piu' diffuso
    if back >= 30:
        return "n"
    top = sorted(area)[int(len(area) * 0.998)]         # il chiaro delle scritte (i pochi punti piu' chiari non contano)
    bare = area.translate(bytes(abs(v - back) <= 4 for v in range(256)))
    if top - back < 28:
        return "b" if bare.count(1) >= len(area) * 0.97 else "n"

    def empty(a, b):                                   # quanto sono vuote le colonne da a a b, dai due lati
        rows = [bare[i:i + CRED_W] for i in range(0, len(bare), CRED_W)]
        return sum(r[a:b].count(1) + r[CRED_W - b:CRED_W - a].count(1) for r in rows) / (2 * (b - a) * len(rows))
    light = area.translate(bytes(v > back + (top - back) // 2 for v in range(256)))
    strokes = light.count(b"\0\1") / light.count(1)    # tratti chiari per punto chiaro: tanti = sottili
    # Un video in 4:3 ha gia' di suo due bande nere ai lati: li' conta quello che c'e' appena dentro
    least = 0.22 if empty(26, 38) >= 0.5 else 0.33
    return "c" if light.count(1) <= len(area) * 0.25 and strokes >= least and empty(0, 18) >= 0.97 else "n"


def frame_kinds(path, start, length, keys=False):
    """Cosa si vede da 'start' in poi, una lettera ogni CRED_STEP secondi (vedi frame_kind). keys: solo dai
    fotogrammi chiave, piu' leggero e un po' meno preciso."""
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-skip_frame", "nokey" if keys else "noref",
           "-noaccurate_seek", "-ss", f"{start:.2f}", "-t", f"{length:.2f}", "-i", str(path), "-map", "0:v:0",
           "-an", "-sn", "-dn", "-f", "rawvideo", "-vf",
           f"fps=1/{CRED_STEP}:start_time=0:round=up,scale={CRED_W}:{CRED_H}:flags=neighbor,format=gray", "-"]
    try:
        out = subprocess.run(gently(cmd), capture_output=True, timeout=300).stdout
    except (OSError, subprocess.SubprocessError):
        return ""
    size = CRED_W * CRED_H
    return "".join(frame_kind(out[i:i + size]) for i in range(0, len(out) - size + 1, size))


def credit_runs(kinds):
    return [m for m in CRED_LINES.finditer(kinds) if m[0].count("c") >= CRED_RUN]


def credits_in(kinds, episode=False):
    """Da che fotogramma partono i titoli (o None): il tratto di titoli piu' lungo, se da li' alla fine c'e' quasi
    solo quello. episode: finita una puntata parte la successiva da sola, e una scena dopo i titoli andrebbe persa."""
    runs = [m for m in credit_runs(kinds) if kinds.count("n", m.start()) <= (len(kinds) - m.start()) * (1 - CRED_COVER)
            and not (episode and "n" * CRED_SCENE in kinds[m.end():])]
    return max(runs, key=lambda m: len(m[0]) - m[0].count("n")).start() if runs else None


def look_back(path, duration, stop=None, short=False, upto=None):
    """Cosa si vede in fondo al video: (da che secondo, le lettere di frame_kinds), o None se non si legge o ci si e'
    fermati. short: i titoli possono durare anche solo dieci secondi (una puntata), l'ultimo pezzo si guarda tutto e non
    solo nei fotogrammi chiave. upto: si arriva almeno fino a questo secondo."""
    kinds, at = "", duration
    least, first = upto or duration * (1 - CRED_LEAST), duration - min(CRED_MAX, duration * CRED_SHARE)
    while at > first:
        if stop and stop():
            return None
        start = max(first, at - CRED_LOOK)
        got = frame_kinds(path, start, at - start, bool(kinds) or not short)
        if not got and not kinds and start > least:
            at = start                       # in qualche film le immagini finiscono prima dell'audio
            continue
        if not got:
            return None                      # il video non si legge
        if kinds:
            n = round((at - start) / CRED_STEP)
            got = got.ljust(n, got[-1])[:n]
        kinds, at = got + kinds, start
        if "c" not in got and at <= least:
            break
    return at, kinds


def movie_credits(path, duration, stop=None):
    """Inizio dei titoli di coda di un film (secondi) o None."""
    at, kinds = look_back(path, duration, stop) or (0, "")
    i = credits_in(kinds)
    return None if i is None else at + i * CRED_STEP


def episode_credits(path, duration, music, stop=None):
    """Inizio dei titoli di coda di una puntata (secondi) o None. Prima si guarda: si vede il secondo esatto. Se sono
    sopra ad altre immagini non si riconoscono, e vale quando parte la sigla finale: lo dice music(). Senza aver
    visto le immagini fin li' (non si leggono, o ci si e' fermati) non si segna niente."""
    seen = look_back(path, duration, stop, short=True)
    i = credits_in(seen[1], episode=True) if seen else None
    if i is not None:
        return seen[0] + i * CRED_STEP
    heard = music() if seen else None
    if heard is not None and heard < seen[0]:
        seen = look_back(path, duration, stop, short=True, upto=heard)
    if heard is None or not seen:
        return None
    # I titoli si vedono, ma dopo c'e' ancora una scena: non si salta niente
    at, kinds = seen
    return None if any(at + m.end() * CRED_STEP > heard for m in credit_runs(kinds)) else heard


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
        if nice:
            cmd = gently(cmd)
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
        if raw:
            return list(struct.unpack(f"<{len(raw) // 4}I", raw))
    except (OSError, EOFError, struct.error, zlib.error):       # non c'e', o rovinato: si rifa'
        pass
    points = fingerprint(path, start, length, nice, stop)
    if points:
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(gzip.compress(struct.pack(f"<{len(points)}I", *points)))
        except OSError:
            pass
    return points


def _hits(a, b, halves=False):
    """I punti di 'a' uguali a uno di 'b', per spostamento: {spostamento: [punti di 'a']}. Con 'halves' basta
    che sia uguale una meta' (16 bit su 32): in due file compressi ognuno per conto suo, uguali per intero
    possono non essercene."""
    hits = {}
    for low, mask in ((0, 0xFFFF), (16, 0xFFFF)) if halves else ((0, 0xFFFFFFFF),):
        where = {}
        for j, v in enumerate(b):
            where.setdefault(v >> low & mask, []).append(j)
        for i, v in enumerate(a):
            same = where.get(v >> low & mask, ())
            if len(same) <= 8:           # di piu': silenzio o rumore di fondo, uguale ovunque
                for j in same:
                    hits.setdefault(j - i, []).append(i)
    return hits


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


def common(a, b, min_len):
    """Il tratto piu' lungo che le due impronte hanno in comune, anche se in punti
    diversi dei due episodi (una scena prima della sigla, un riassunto...).
    Restituisce ((inizio_a, fine_a), (inizio_b, fine_b)) in secondi, oppure None."""
    hits, best = _hits(a, b, halves=True), None
    for shift in sorted(hits, key=lambda k: -len(hits[k]))[:40]:
        start = end = None
        for s, e, _ in _runs(a, b, {shift: hits[shift]}):
            if end is None or s - end > JOIN:
                start, same = s, 0
            end, same = e, same + e - s
            if same >= (end - start) * 0.4 and (best is None or end - start > best[1] - best[0]):
                best = (start, end, shift)
    if best is None or (best[1] - best[0]) * POINT < min_len:
        return None
    s, e, shift = best
    return (s * POINT, e * POINT), ((s + shift) * POINT, (e + shift) * POINT)


def shared(a, others, least, good):
    """Il tratto che l'episodio 'a' ha in comune coi vicini. others: coppie (episodio, impronta), una alla
    volta, i piu' vicini prima; good(inizio, fine): puo' essere quello che si cerca. Al primo tratto lungo ci
    si ferma. Se sono corti vince quello che ne contiene di piu': di una sigla con pezzi che cambiano un
    vicino puo' averne solo una parte.
    [(episodio, inizio, fine)]: prima quello di 'a' (None), poi dov'e' nei vicini. Vuoto se non c'e'."""
    seen = []
    for o, b in others:
        m = common(a, b, least)
        if m and good(*m[0]):
            seen.append((*m[0], (o, *m[1])))
            if m[0][1] - m[0][0] >= SURE:
                break

    def inside(x):
        return [y for y in seen if min(x[1], y[1]) - max(x[0], y[0]) > 0.6 * (y[1] - y[0])]
    best = max(seen, key=lambda x: (x[1] - x[0] >= SURE, len(inside(x)), x[1] - x[0]), default=None)
    if best is None or best[1] - best[0] < SURE and len(inside(best)) < 2:
        return []
    return [(None, *best[:2])] + [y[2] for y in inside(best)]


def find_intro(a, others):
    """La sigla iniziale di 'a' (impronta dei suoi primi minuti): vedi shared()."""
    return shared(a, others, INTRO_MIN, lambda s, e: e - s <= INTRO_MAX)


def closing(s, e, end):
    """Un tratto di musica che chiude l'episodio, che finisce a 'end': dopo restano al massimo una scenetta o le
    anticipazioni. Una musica che torna in mezzo all'episodio non lo e', e nemmeno due copie dello stesso video."""
    return 0.4 * (end - s) <= e - s <= CREDITS_MAX


def find_credits(a, others):
    """La sigla finale di 'a' (impronta dei suoi ultimi minuti): vedi shared()."""
    return shared(a, others, CREDITS_MIN, lambda s, e: closing(s, e, len(a) * POINT))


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
    if nice:
        cmd = gently(cmd)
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
    """Le battute di una traccia: [(inizio, fine, testo normalizzato)]. None se interrotto: si rifa'."""
    info = _stream(path, index)
    if info.get("codec_name") in SUB_IMAGE:
        return read_image_subs(path, index, info, length, nice, stop)
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error"]
    if length:
        cmd += ["-t", f"{length:.1f}"]
    cmd += ["-i", str(path), "-map", f"0:{index}", "-f", "srt", "-"]
    if nice:
        cmd = gently(cmd)
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        waited, out = 0.0, b""
        while True:
            try:
                out, _ = proc.communicate(timeout=2)
                break
            except subprocess.TimeoutExpired:
                waited += 2
                if waited > SUB_READ or (stop and stop()):
                    proc.kill()
                    proc.communicate()
                    return [] if waited > SUB_READ else None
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
    except (OSError, EOFError, ValueError, zlib.error):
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
        for s, e, shift in _runs(a, b, _hits(a, b)):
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
